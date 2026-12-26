import * as api from "@/lib/backend/api";
import { metadataLoadBudgetMs } from "./metadataLoadBudget";
import type { MetadataCacheInvalidation } from "./metadataResultCache";

type Identity = [connectionId: string, database: string, schema: string, table: string, catalog?: string];
type Facet = "columns" | "indexes" | "foreignKeys";
interface PendingRead {
  identity: Identity;
  facet: Facet;
  promise: Promise<unknown>;
  shared: boolean;
  timer: ReturnType<typeof setTimeout>;
}
const pending = new Map<string, PendingRead>();

function copy<T>(value: T): T {
  return typeof structuredClone === "function" ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

// Only overlap identical ordinary reads. Cache lifetime and publication stay
// with each consumer. Never treat completion candidates as full columns.
function read<T>(facet: Facet, identity: Identity, load: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([facet, ...identity]);
  const current = pending.get(key);
  if (current) {
    // Several consumers annotate their metadata. A follower must own its copy.
    current.shared = true;
    return current.promise.then((value) => copy(value as T));
  }
  // Detach stalled transports without changing the original caller's timeout.
  const forget = () => {
    if (pending.get(key) === entry) pending.delete(key);
  };
  const promise = load().finally(() => {
    clearTimeout(entry.timer);
    forget();
  });
  const entry: PendingRead = { identity, facet, promise, shared: false, timer: setTimeout(forget, metadataLoadBudgetMs()) };
  pending.set(key, entry);
  return promise.then((value) => (entry.shared ? copy(value) : value));
}

export function invalidatePendingTableReads(match: MetadataCacheInvalidation, facet?: Facet) {
  for (const [key, entry] of pending) {
    if (facet && facet !== entry.facet) continue;
    const [connectionId, database, schema, table] = entry.identity;
    if (match.connectionId != null && connectionId !== match.connectionId) continue;
    if (match.database != null && database !== match.database) continue;
    if (match.schema != null && schema !== match.schema) continue;
    if (match.tableName != null && table !== match.tableName) continue;
    clearTimeout(entry.timer);
    pending.delete(key);
  }
}

export const tableReads = {
  getColumns(...args: Parameters<typeof api.getColumns>) {
    const [connection, database, schema, table, catalog, session, currentSchema, exact, sessionObjects] = args;
    if (session != null || currentSchema != null || exact || sessionObjects) return api.getColumns(...args);
    return read("columns", [connection, database, schema, table, catalog], () => api.getColumns(...args));
  },
  listIndexes(...args: Parameters<typeof api.listIndexes>) {
    const [connection, database, schema, table, catalog, exact] = args;
    if (exact) return api.listIndexes(...args);
    return read("indexes", [connection, database, schema, table, catalog], () => api.listIndexes(...args));
  },
  listForeignKeys(...args: Parameters<typeof api.listForeignKeys>) {
    const [connection, database, schema, table, catalog, exact] = args;
    if (exact) return api.listForeignKeys(...args);
    return read("foreignKeys", [connection, database, schema, table, catalog], () => api.listForeignKeys(...args));
  },
};
