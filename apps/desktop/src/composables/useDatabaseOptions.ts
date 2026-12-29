import { ref } from "vue";
import { useConnectionStore } from "@/stores/connectionStore";
import { filterDatabaseNamesForConnection } from "@/lib/database/visibleDatabases";
import { isDorisFamilyCatalogCapable, supportsQueryTargetDatabaseListing } from "@/lib/database/databaseFeatureSupport";
import { usesTreeSchemaMode } from "@/lib/database/databaseCapabilities";
import { isInternalDorisCatalog } from "@/lib/database/databaseFeatureSupport";
import { connectionUsesConnectionRootSchemaMode } from "@/lib/database/jdbcDialect";
import type { CatalogInfo, ConnectionConfig } from "@/types/database";
import * as api from "@/lib/backend/api";

type NamespaceOptionsConnection = Pick<
  ConnectionConfig,
  "database" | "db_type" | "driver_profile" | "driver_label" | "connection_string" | "jdbc_driver_class" | "jdbc_driver_paths" | "visible_databases" | "visible_database_patterns" | "visible_schemas" | "schema_visibility" | "username" | "show_system_schemas"
> &
  Partial<Pick<ConnectionConfig, "database_info">>;
export function catalogDatabaseOptionsKey(connectionId: string, catalog: string): string {
  return `${connectionId}:${catalog}`;
}

export function queryCatalogSelectorVisible(catalogs: CatalogInfo[]): boolean {
  return catalogs.some((catalog) => !isInternalDorisCatalog(catalog.catalog_type, catalog.name));
}

export function selectedQueryCatalogName(catalogs: CatalogInfo[], tabCatalog?: string): string {
  if (tabCatalog) return tabCatalog;
  return catalogs.find((catalog) => isInternalDorisCatalog(catalog.catalog_type, catalog.name))?.name ?? "";
}

export function normalizedQueryTabCatalog(catalogs: CatalogInfo[], selectedCatalog: string): string | undefined {
  if (!selectedCatalog) return undefined;
  const catalog = catalogs.find((candidate) => candidate.name === selectedCatalog);
  return catalog && isInternalDorisCatalog(catalog.catalog_type, catalog.name) ? undefined : selectedCatalog;
}

export function databaseAfterCatalogChange(currentDatabase: string, databaseOptions: string[]): string {
  return databaseOptions.includes(currentDatabase) ? currentDatabase : "";
}

export function databaseOptionsForConnection(databaseNames: string[], connection: (Pick<ConnectionConfig, "db_type" | "visible_databases"> & Partial<Pick<ConnectionConfig, "database" | "database_info">>) | undefined): string[] {
  const names = filterDatabaseNamesForConnection(databaseNames, connection);
  const configuredDatabase = connection?.database?.trim() || connection?.database_info?.currentDatabase?.trim();
  if (names.length === 0 && configuredDatabase) return [configuredDatabase];
  if (names.length === 0 && usesTreeSchemaMode(connection?.db_type)) return [""];
  return names;
}

export function namespaceOptionsAreSchemas(connection: NamespaceOptionsConnection | undefined): boolean {
  return connectionUsesConnectionRootSchemaMode(connection);
}

export async function fetchNamespaceOptionsForConnection(connectionId: string, connection: NamespaceOptionsConnection): Promise<string[]> {
  if (namespaceOptionsAreSchemas(connection)) {
    const database = connection.database || "";
    // Oracle, Dameng, and their inferred JDBC dialects expose schemas directly
    // below the connection; their catalog/database listing is not the namespace
    // picker used by schema-aware UI surfaces.
    return (await useConnectionStore().readVisibleSchemaSelection(connectionId, database)).visibleNames;
  }

  const databases = await api.listDatabases(connectionId);
  return databaseOptionsForConnection(
    databases.map((database) => database.name),
    connection,
  );
}

export async function fetchCatalogNamespaceOptions(connectionId: string, catalog: string, connection: NamespaceOptionsConnection): Promise<string[]> {
  const dbs = await api.listDorisCatalogDatabases(connectionId, catalog);
  return databaseOptionsForConnection(
    dbs.map((db) => db.name),
    connection,
  );
}

export async function fetchSqlFileTargetOptions(connectionId: string, connection: NamespaceOptionsConnection, verifyDrop = false): Promise<string[]> {
  if (!verifyDrop) return fetchNamespaceOptionsForConnection(connectionId, connection);
  // A cached owner or the configured database fallback is not proof that
  // the tree row the user dropped a file on is still visible.
  if (namespaceOptionsAreSchemas(connection)) {
    return (await useConnectionStore().readVisibleSchemaSelection(connectionId, connection.database || "", true)).visibleNames;
  }
  const databases = await api.listDatabases(connectionId);
  return filterDatabaseNamesForConnection(
    databases.map((database) => database.name),
    connection,
  );
}

export function useDatabaseOptions(connectionOptions?: { activate: boolean }) {
  const connectionStore = useConnectionStore();

  const databaseOptions = ref<Record<string, string[]>>({});
  const loadingDatabaseOptions = ref<Record<string, boolean>>({});
  const catalogOptions = ref<Record<string, CatalogInfo[]>>({});
  const loadingCatalogOptions = ref<Record<string, boolean>>({});
  const catalogDatabaseOptions = ref<Record<string, string[]>>({});
  const loadingCatalogDatabaseOptions = ref<Record<string, boolean>>({});
  const databaseRequests = new Map<string, Promise<void>>();
  const catalogRequests = new Map<string, Promise<CatalogInfo[]>>();
  const catalogDatabaseRequests = new Map<string, Promise<string[]>>();

  async function loadDatabaseOptions(connectionId: string, catalog?: string): Promise<void> {
    const connection = connectionStore.getConfig(connectionId);
    if (!connection) return;

    const requestKey = `${connectionId}:${catalog ?? ""}`;
    const pending = databaseRequests.get(requestKey);
    if (pending) return pending;

    const request = (async () => {
      loadingDatabaseOptions.value[connectionId] = true;
      try {
        await connectionStore.ensureConnected(connectionId, connectionOptions);
        if (connection.db_type === "redis") {
          const dbs = await api.redisListDatabases(connectionId);
          databaseOptions.value[connectionId] = databaseOptionsForConnection(
            dbs.map((db) => String(db.db)),
            connection,
          );
        } else if (connection.db_type === "mongodb") {
          databaseOptions.value[connectionId] = filterDatabaseNamesForConnection(await api.mongoListDatabases(connectionId), connection);
        } else if (connection.db_type === "dameng") {
          databaseOptions.value[connectionId] = await fetchNamespaceOptionsForConnection(connectionId, connection);
        } else if (supportsQueryTargetDatabaseListing(connection.db_type)) {
          databaseOptions.value[connectionId] = filterDatabaseNamesForConnection(await api.documentListDatabases(connectionId), connection);
        } else if (catalog && isDorisFamilyCatalogCapable(connection?.db_type, connection?.driver_profile)) {
          const dbs = await api.listDorisCatalogDatabases(connectionId, catalog);
          databaseOptions.value[connectionId] = databaseOptionsForConnection(
            dbs.map((db) => db.name),
            connection,
          );
        } else {
          const dbs = await api.listDatabases(connectionId);
          databaseOptions.value[connectionId] = databaseOptionsForConnection(
            dbs.map((db) => db.name),
            connection,
          );
        }
      } finally {
        loadingDatabaseOptions.value[connectionId] = false;
        databaseRequests.delete(requestKey);
      }
    })();
    databaseRequests.set(requestKey, request);
    return request;
  }

  async function loadCatalogOptions(connectionId: string): Promise<CatalogInfo[]> {
    const cached = catalogOptions.value[connectionId];
    if (cached) return cached;
    const pending = catalogRequests.get(connectionId);
    if (pending) return pending;

    const request = (async () => {
      loadingCatalogOptions.value[connectionId] = true;
      try {
        await connectionStore.ensureConnected(connectionId, connectionOptions);
        const catalogs = await api.listDorisCatalogs(connectionId);
        catalogOptions.value[connectionId] = catalogs;
        return catalogs;
      } finally {
        loadingCatalogOptions.value[connectionId] = false;
        catalogRequests.delete(connectionId);
      }
    })();
    catalogRequests.set(connectionId, request);
    return request;
  }

  async function loadCatalogDatabaseOptions(connectionId: string, catalog: string): Promise<string[]> {
    const key = catalogDatabaseOptionsKey(connectionId, catalog);
    const cached = catalogDatabaseOptions.value[key];
    if (cached) return cached;
    const pending = catalogDatabaseRequests.get(key);
    if (pending) return pending;

    const request = (async () => {
      loadingCatalogDatabaseOptions.value[key] = true;
      try {
        await connectionStore.ensureConnected(connectionId, connectionOptions);
        const connection = connectionStore.getConfig(connectionId);
        const databases = await api.listDorisCatalogDatabases(connectionId, catalog);
        const names = databaseOptionsForConnection(
          databases.map((database) => database.name),
          connection,
        );
        catalogDatabaseOptions.value[key] = names;
        return names;
      } finally {
        loadingCatalogDatabaseOptions.value[key] = false;
        catalogDatabaseRequests.delete(key);
      }
    })();
    catalogDatabaseRequests.set(key, request);
    return request;
  }

  async function getDatabaseOptions(connectionId: string, options?: { databasesOnly?: boolean }): Promise<string[]> {
    if (options?.databasesOnly && namespaceOptionsAreSchemas(connectionStore.getConfig(connectionId))) return [];
    if (!databaseOptions.value[connectionId]) {
      await loadDatabaseOptions(connectionId);
    }
    return databaseOptions.value[connectionId] ?? [];
  }

  return {
    databaseOptions,
    loadingDatabaseOptions,
    loadDatabaseOptions,
    getDatabaseOptions,
    catalogOptions,
    loadingCatalogOptions,
    loadCatalogOptions,
    catalogDatabaseOptions,
    loadingCatalogDatabaseOptions,
    loadCatalogDatabaseOptions,
  };
}
