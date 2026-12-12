import { useConnectionStore } from "@/stores/connectionStore";
import { isSchemaAware as isSchemaAwareType, isSingleDatabase, usesTreeSchemaMode } from "@/lib/database/databaseCapabilities";
import { sortSidebarNames } from "@/lib/database/databaseTree";
import { filterSchemaNamesForConnection, schemaVisibilityDatabaseKey } from "@/lib/database/visibleDatabases";
import { loadingSchemaOptionsByKey, schemaOptionRequestGenerations, schemaOptionMetadata, schemaOptionRequests, schemaOptionsByKey, schemaOptionsErrorByKey, supersedeSchemaOptionsRequests } from "@/lib/database/schemaOptionsCache";
import type { ConnectionConfig } from "@/types/database";

export function hasSchemaOptionsCacheEntry(options: Record<string, string[]>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(options, key);
}

export function schemaOptionsCacheKey(connectionId: string, database: string, showSystemSchemas: boolean): string {
  return `${connectionId}:${database}:${showSystemSchemas ? "show-system" : "hide-system"}`;
}

export function schemaOptionsForConnection(schemaNames: string[], connection: Partial<ConnectionConfig> | undefined, database = "", oracleMaintainedSchemas?: ReadonlySet<string>): string[] {
  // Keep numeric schema suffixes in human order (SCHEMA2 before SCHEMA10), matching the database tree.
  return sortSidebarNames(filterSchemaNamesForConnection(schemaNames, connection, database, { oracleMaintainedSchemas }));
}

export function useSchemaOptions() {
  const connectionStore = useConnectionStore();

  const schemaOptions = schemaOptionsByKey;
  const loadingSchemaOptions = loadingSchemaOptionsByKey;

  function cacheKey(connectionId: string, database: string) {
    return schemaOptionsCacheKey(connectionId, database, true);
  }

  function isSchemaAware(connectionId: string): boolean {
    return isSchemaAwareType(connectionStore.getConfig(connectionId)?.db_type);
  }

  async function loadSchemaOptions(connectionId: string, database: string, force = false) {
    if (!isSchemaAware(connectionId)) return;
    const connection = connectionStore.getConfig(connectionId);
    const dbType = connection?.db_type;
    if (!database && !isSingleDatabase(dbType) && !usesTreeSchemaMode(dbType)) return;

    // A forced read is a metadata freshness boundary: the picker may be holding
    // a list loaded before the schema set changed, or before the AI chat was
    // retargeted to this database (#16609). Supersede the in-flight reads so a
    // slow answer cannot land after the fresh one, but keep the cached list: it
    // stays on screen until the replacement arrives, and survives a failed read
    // instead of turning the picker (and the editor toolbar, which shares the
    // key) blank (#16628).
    if (force) supersedeSchemaOptionsRequests(connectionId, database);
    const key = cacheKey(connectionId, database);
    const databaseKey = schemaVisibilityDatabaseKey(connection, database);
    const overrides = connection?.schema_visibility?.databases[databaseKey];
    const selected = overrides ? Object.keys(overrides).filter((name) => overrides[name]) : connection?.visible_schemas?.[databaseKey];
    const signature = JSON.stringify(selected);
    const cached = schemaOptions.value[key];
    const lastLoad = schemaOptionMetadata.get(key);
    const revision = connectionStore.schemaChoiceRevision(connectionId, database);
    const refresh = force || (!!cached && lastLoad?.selection !== signature && selected?.some((name) => !cached.includes(name)) === true);
    if (cached && !refresh && lastLoad?.revision === revision) return;
    const pending = schemaOptionRequests.get(key);
    if (pending) return pending;
    let generation = (schemaOptionRequestGenerations.get(key) ?? 0) + 1;
    schemaOptionRequestGenerations.set(key, generation);

    let request!: Promise<void>;
    request = (async () => {
      loadingSchemaOptions.value[key] = true;
      try {
        await connectionStore.ensureConnected(connectionId, { activate: false });
        if (schemaOptionRequestGenerations.get(key) !== generation) return;
        const selectionRequest = connectionStore.readVisibleSchemaSelection(connectionId, database, refresh);
        // The forced store read synchronously invalidates both shared caches.
        // Keep this request registered under the generation it just started.
        if (refresh) {
          generation = schemaOptionRequestGenerations.get(key) ?? generation;
          schemaOptionRequests.set(key, request);
          loadingSchemaOptions.value[key] = true;
        }
        const requestRevision = connectionStore.schemaChoiceRevision(connectionId, database);
        const selection = await selectionRequest;
        if (schemaOptionRequestGenerations.get(key) !== generation || requestRevision !== connectionStore.schemaChoiceRevision(connectionId, database)) return;
        schemaOptionMetadata.set(key, { selection: signature, oracleMaintainedSchemas: selection.oracleMaintainedSchemas, revision: requestRevision });
        schemaOptions.value[key] = selection.names;
        delete schemaOptionsErrorByKey.value[key];
      } catch (e) {
        if (schemaOptionRequestGenerations.get(key) === generation) {
          // Keep whatever list is already there. A stale list is still navigable and
          // is shared with the editor toolbar; an empty one is not, and hiding the
          // failure behind `[]` was the user-visible part of the bug.
          if (!hasSchemaOptionsCacheEntry(schemaOptions.value, key)) schemaOptions.value[key] = [];
          schemaOptionsErrorByKey.value[key] = e;
        }
        throw e;
      } finally {
        if (schemaOptionRequestGenerations.get(key) === generation) {
          loadingSchemaOptions.value[key] = false;
          schemaOptionRequests.delete(key);
        }
      }
    })();
    schemaOptionRequests.set(key, request);
    return request;
  }

  function getSchemaOptionsForDb(connectionId: string, database: string): string[] {
    const key = cacheKey(connectionId, database);
    return schemaOptionsForConnection(schemaOptions.value[key] ?? [], connectionStore.getConfig(connectionId), database, schemaOptionMetadata.get(key)?.oracleMaintainedSchemas);
  }

  /** The last refresh failure for a picker target, or `undefined` when it is fresh. */
  function getSchemaOptionsError(connectionId: string, database: string): unknown {
    return schemaOptionsErrorByKey.value[cacheKey(connectionId, database)];
  }

  function isLoadingSchemas(connectionId: string, database: string): boolean {
    return !!loadingSchemaOptions.value[cacheKey(connectionId, database)];
  }

  return {
    schemaOptions,
    loadingSchemaOptions,
    loadSchemaOptions,
    getSchemaOptionsForDb,
    getSchemaOptionsError,
    isLoadingSchemas,
    isSchemaAware,
  };
}
