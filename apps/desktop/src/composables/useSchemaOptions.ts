import { useConnectionStore } from "@/stores/connectionStore";
import { isSchemaAware as isSchemaAwareType, isSingleDatabase, usesTreeSchemaMode } from "@/lib/database/databaseCapabilities";
import { sortSidebarNames } from "@/lib/database/databaseTree";
import { filterSchemaNamesForConnection } from "@/lib/database/visibleDatabases";
import { invalidateSchemaOptionsCache, loadingSchemaOptionsByKey, schemaOptionRequestGenerations, schemaOptionRequests, schemaOptionsByKey } from "@/lib/database/schemaOptionsCache";
import type { ConnectionConfig } from "@/types/database";
import * as api from "@/lib/backend/api";

export function hasSchemaOptionsCacheEntry(options: Record<string, string[]>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(options, key);
}

export function schemaOptionsCacheKey(connectionId: string, database: string, showSystemSchemas: boolean): string {
  return `${connectionId}:${database}:${showSystemSchemas ? "show-system" : "hide-system"}`;
}

export function schemaOptionsForConnection(schemaNames: string[], connection: Pick<ConnectionConfig, "db_type" | "driver_profile" | "visible_databases" | "visible_schemas" | "excluded_schemas" | "show_system_schemas"> | undefined, database = ""): string[] {
  // Keep numeric schema suffixes in human order (SCHEMA2 before SCHEMA10), matching the database tree.
  return sortSidebarNames(filterSchemaNamesForConnection(schemaNames, connection, database));
}

export function useSchemaOptions() {
  const connectionStore = useConnectionStore();

  const schemaOptions = schemaOptionsByKey;
  const loadingSchemaOptions = loadingSchemaOptionsByKey;

  function cacheKey(connectionId: string, database: string) {
    return schemaOptionsCacheKey(connectionId, database, connectionStore.getConfig(connectionId)?.show_system_schemas === true);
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
    // retargeted to this database (#16609). Drop both in-flight and cached
    // answers for the scope before starting the replacement request.
    if (force) invalidateSchemaOptionsCache(connectionId, database);
    const key = cacheKey(connectionId, database);
    if (!force && hasSchemaOptionsCacheEntry(schemaOptions.value, key)) return;
    const pending = schemaOptionRequests.get(key);
    if (pending && !force) return pending;

    const generation = (schemaOptionRequestGenerations.get(key) ?? 0) + 1;
    schemaOptionRequestGenerations.set(key, generation);

    const request = (async () => {
      loadingSchemaOptions.value[key] = true;
      try {
        await connectionStore.ensureConnected(connectionId, { activate: false });
        const names = schemaOptionsForConnection(await api.listSchemas(connectionId, database), connection, database);
        if (schemaOptionRequestGenerations.get(key) === generation) schemaOptions.value[key] = names;
      } catch (e) {
        if (schemaOptionRequestGenerations.get(key) === generation) schemaOptions.value[key] = [];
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
    return schemaOptions.value[cacheKey(connectionId, database)] ?? [];
  }

  function isLoadingSchemas(connectionId: string, database: string): boolean {
    return !!loadingSchemaOptions.value[cacheKey(connectionId, database)];
  }

  return {
    schemaOptions,
    loadingSchemaOptions,
    loadSchemaOptions,
    getSchemaOptionsForDb,
    isLoadingSchemas,
    isSchemaAware,
  };
}
