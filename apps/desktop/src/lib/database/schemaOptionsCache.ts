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
 * The last failure of a background refresh, per cache key. A forced re-read now
 * keeps the list already on screen when the request fails, so the pickers need a
 * way to say "this list is the previous one" instead of silently showing stale
 * schemas (or silently going blank, which is what used to happen).
 */
export const schemaOptionsErrorByKey = ref<Record<string, unknown>>({});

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
  for (const key of schemaOptionsCacheKeysInScope(connectionId, database)) {
    delete schemaOptionsByKey.value[key];
    delete loadingSchemaOptionsByKey.value[key];
    delete schemaOptionsErrorByKey.value[key];
    schemaOptionMetadata.delete(key);
    schemaOptionRequests.delete(key);
    schemaOptionRequestGenerations.set(key, (schemaOptionRequestGenerations.get(key) ?? 0) + 1);
  }
}

/**
 * Makes any read in flight for a connection/database obsolete without dropping the
 * list the picker is already showing. A forced refresh is a freshness check, not a
 * "forget what you know": the replacement list replaces the cached one only once it
 * arrives, so opening the dropdown does not blank out until a round trip completes
 * and a failed read leaves the previous list usable (#16628).
 */
export function supersedeSchemaOptionsRequests(connectionId: string, database?: string): void {
  for (const key of schemaOptionsCacheKeysInScope(connectionId, database)) {
    delete loadingSchemaOptionsByKey.value[key];
    delete schemaOptionsErrorByKey.value[key];
    schemaOptionRequests.delete(key);
    schemaOptionRequestGenerations.set(key, (schemaOptionRequestGenerations.get(key) ?? 0) + 1);
  }
}

/**
 * Keys are `<connectionId>:<database>:<system filter>`, so a database-scoped scope
 * matches both system-schema variants without touching other databases.
 */
function schemaOptionsCacheKeysInScope(connectionId: string, database?: string): string[] {
  const prefix = database === undefined ? `${connectionId}:` : `${connectionId}:${database}:`;
  const affected = new Set([...Object.keys(schemaOptionsByKey.value), ...Object.keys(loadingSchemaOptionsByKey.value), ...Object.keys(schemaOptionsErrorByKey.value), ...schemaOptionRequests.keys(), ...schemaOptionRequestGenerations.keys()]);
  return [...affected].filter((key) => key.startsWith(prefix));
}
