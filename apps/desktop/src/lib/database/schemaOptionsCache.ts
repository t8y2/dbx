import { ref } from "vue";

/**
 * Schema names offered by the query editor's schema picker, keyed by
 * `connectionId:database:show-system|hide-system`.
 *
 * The list lives here instead of inside `useSchemaOptions()` so every picker shares
 * one cache and the app can drop it after the schemas change (#14582). A per-call
 * `ref` left the toolbar showing the list it loaded on mount even after the sidebar
 * had re-read the database.
 */
export const schemaOptionsByKey = ref<Record<string, string[]>>({});
export const loadingSchemaOptionsByKey = ref<Record<string, boolean>>({});
export const schemaOptionMetadata = new Map<string, { selection: string | undefined; oracleMaintainedSchemas?: ReadonlySet<string>; revision: number }>();

/**
 * In-flight list requests and the generation they were started under. They are
 * shared with the cache so a forced refresh can supersede an older request;
 * without the generation guard, a slow stale response would write itself back
 * after the refresh and restore the very list we just dropped (#16609).
 */
export const schemaOptionRequests = new Map<string, Promise<void>>();
export const schemaOptionRequestGenerations = new Map<string, number>();

/**
 * Drops the cached schema lists for a connection, or for a single database of it.
 * Keys are `<connectionId>:<database>:<system filter>`, so a database-scoped
 * invalidation matches both system-schema variants without touching other databases.
 * A generation bump also makes any in-flight response for those keys obsolete.
 */
export function invalidateSchemaOptionsCache(connectionId: string, database?: string): void {
  const prefix = database === undefined ? `${connectionId}:` : `${connectionId}:${database}:`;
  const affected = new Set([...Object.keys(schemaOptionsByKey.value), ...Object.keys(loadingSchemaOptionsByKey.value), ...schemaOptionRequests.keys(), ...schemaOptionRequestGenerations.keys()]);
  for (const key of affected) {
    if (!key.startsWith(prefix)) continue;
    delete schemaOptionsByKey.value[key];
    delete loadingSchemaOptionsByKey.value[key];
    schemaOptionMetadata.delete(key);
    schemaOptionRequests.delete(key);
    schemaOptionRequestGenerations.set(key, (schemaOptionRequestGenerations.get(key) ?? 0) + 1);
  }
}
