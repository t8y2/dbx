import type { CatalogInfo, ConnectionConfig, DatabaseType, TreeNodeType } from "@/types/database";
import { supportsDatabaseFeature } from "@/lib/database/databaseDriverManifest";
import { canEditTableStructure } from "@/lib/table/tableStructureCapabilities";
import { CLEARABLE_QUERY_SCHEMA_TYPES, DATABASE_OBJECT_TREE_TYPES, DATABASE_SCHEMA_QUALIFIED_TYPES, FETCH_FIRST_TYPES, PG_LIKE_STRUCTURE_TYPES, PG_VACUUM_TYPES, SCHEMA_AWARE_TYPES, SHOW_SYSTEM_DATABASES_TYPES, SINGLE_DATABASE_TYPES, TREE_SCHEMA_TYPES } from "@/lib/database/databaseCapabilitySets";
import { supportsRegisteredConnectionScopedQueryExecution, supportsRegisteredQueryTargetDatabaseListing, usesRegisteredConnectionOnlyQueryTarget } from "@/lib/database/sqlExecutionTargetRegistry";

/** The native GaussDB connection uses the PostgreSQL metadata pool. The M profile uses JDBC. */
export function canReadTableOwner(dbType: DatabaseType | undefined, connection?: Pick<ConnectionConfig, "db_type" | "driver_profile">): boolean {
  return dbType === "postgres" || (dbType === "gaussdb" && connection?.db_type === "gaussdb" && connection.driver_profile?.trim().toLowerCase() !== "gaussdb-m");
}

export function isSchemaAware(dbType?: DatabaseType): boolean {
  return !!dbType && SCHEMA_AWARE_TYPES.has(dbType);
}

/**
 * Engines whose "system" namespace lives at the database level instead of
 * inside a database. MySQL (and its MySQL-compatible family) expose
 * `information_schema` / `performance_schema` / `mysql` / `sys` as *databases*,
 * so the "show system objects" setting toggles the database list itself rather
 * than a schema list.
 */
export function supportsShowSystemDatabases(dbType?: DatabaseType): boolean {
  return !!dbType && SHOW_SYSTEM_DATABASES_TYPES.has(dbType);
}

/**
 * Whether the "show system schemas / databases" setting is meaningful for this
 * engine at either level. Schema-aware engines filter their schema list;
 * MySQL-family engines filter their database list.
 */
export function supportsShowSystemObjectsSetting(dbType?: DatabaseType): boolean {
  return isSchemaAware(dbType) || supportsShowSystemDatabases(dbType);
}

export function supportsDatabaseSchemaQualifier(dbType?: DatabaseType): boolean {
  return !!dbType && DATABASE_SCHEMA_QUALIFIED_TYPES.has(dbType);
}

export function supportsDatabaseNameCompletion(dbType?: DatabaseType): boolean {
  return !!dbType && ((!isSchemaAware(dbType) && !isSingleDatabase(dbType)) || dbType === "sqlserver" || dbType === "snowflake");
}

/**
 * Doris-family engines that support multi-catalog federation (`SHOW CATALOGS`):
 * Doris (incl. SelectDB) and StarRocks. Manticore Search shares the MySQL code
 * path but has no catalog concept, so it is excluded.
 */
export function isDorisFamilyCatalogCapable(dbType?: DatabaseType, driverProfile?: string | null): boolean {
  if (dbType === "doris" || dbType === "starrocks") return true;
  return driverProfile === "doris" || driverProfile === "selectdb" || driverProfile === "starrocks";
}

export function connectionIsDorisFamilyCatalogCapable(connection: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined): boolean {
  if (!connection) return false;
  return isDorisFamilyCatalogCapable(connection.db_type, connection.driver_profile);
}

/**
 * Whether a Doris/StarRocks catalog is the engine's built-in (non-federated)
 * catalog. Doris names it `internal` (Type=`internal`); StarRocks names it
 * `default_catalog` (Type=`Internal`). The `catalogType` column is the
 * cross-engine signal, so it is matched case-insensitively, falling back to the
 * canonical Doris name `internal` when the type is absent (very old / proxied
 * deployments). Mirrors `CatalogInfo::is_internal` on the backend.
 */
export function isInternalDorisCatalog(catalogType?: string | null, catalogName?: string | null): boolean {
  const type = (catalogType ?? "").trim().toLowerCase();
  if (type) return type === "internal";
  return (catalogName ?? "").trim() === "internal";
}

/**
 * Normalize a Doris/StarRocks catalog name for metadata APIs and caches.
 * Built-in catalogs (`internal` in Doris, `default_catalog` in StarRocks, or
 * any catalog whose `catalog_type` is `internal`) resolve to `undefined` so
 * they share the default internal-catalog cache and backend dispatch path
 * (mirroring `resolve_external_doris_catalog` in `dbx-core`).
 */
export function normalizeDorisExternalCatalogName(catalogName?: string | null, knownCatalogs?: readonly Pick<CatalogInfo, "name" | "catalog_type">[]): string | undefined {
  const trimmed = catalogName?.trim();
  if (!trimmed) return undefined;
  const matched = knownCatalogs?.find((catalog) => catalog.name.toLowerCase() === trimmed.toLowerCase());
  if (matched) {
    return isInternalDorisCatalog(matched.catalog_type, matched.name) ? undefined : matched.name;
  }
  const lower = trimmed.toLowerCase();
  if (lower === "internal" || lower === "default_catalog") return undefined;
  return trimmed;
}

/**
 * Keep the catalog grouping layer whenever SHOW CATALOGS exposes an external
 * catalog. A single visible external catalog still carries namespace
 * information that cannot be represented by the flat database tree.
 */
export function shouldShowDorisCatalogTree(catalogs: readonly CatalogInfo[]): boolean {
  return catalogs.some((catalog) => !isInternalDorisCatalog(catalog.catalog_type, catalog.name));
}

export function usesTreeSchemaMode(dbType?: DatabaseType): boolean {
  return !!dbType && TREE_SCHEMA_TYPES.has(dbType);
}

export function canConfigureVisibleSchemasForTreeNode(dbType: DatabaseType | undefined, nodeType: TreeNodeType, database?: string | null): boolean {
  if (!isSchemaAware(dbType)) return false;
  if (nodeType === "database") return database != null;
  return nodeType === "connection" && !usesTreeSchemaMode(dbType);
}

export function usesDatabaseObjectTreeMode(dbType?: DatabaseType): boolean {
  return !!dbType && DATABASE_OBJECT_TREE_TYPES.has(dbType);
}

export function databaseObjectTreeQuerySchema(dbType: DatabaseType | undefined, database: string, schema?: string): string {
  if (usesDatabaseObjectTreeMode(dbType)) return "";
  return schema || database;
}

/**
 * Cloud Spanner is the one schema-aware type whose default schema is the empty string: that is the
 * literal name of GoogleSQL's user schema, and the agent forwards it to the driver verbatim. Every
 * `schema || database` fallback therefore has to be bypassed, because `database` holds a resource
 * path (`projects/…/databases/db`) that is never a schema name and matches no metadata.
 *
 * Named schemas (Spanner 2024+) pass through unchanged. Callers that already collapsed
 * `schema || node.database` are normalized back to the blank schema, which is safe because a Spanner
 * schema identifier is letters, digits and underscores and can never contain the path separator.
 */
export function spannerObjectTreeSchema(schema?: string): string {
  return schema && !schema.includes("/") ? schema : "";
}

/**
 * Whether a schema tree node carries a name its children can be loaded for. Cloud Spanner is the one
 * type where the empty string is a real schema name (GoogleSQL's user schema), so a plain truthiness
 * check would leave that node expandable but permanently empty. Every other type keeps the
 * truthiness test, which also filters the undefined schema on nodes that have no schema level.
 */
export function schemaNodeHasLoadableName(dbType: DatabaseType | undefined, schema?: string): boolean {
  return dbType === "spanner" ? schema != null : !!schema;
}

export function databaseObjectTreeNodeSchema(dbType: DatabaseType | undefined, database: string, schema?: string): string | undefined {
  if (usesDatabaseObjectTreeMode(dbType)) return undefined;
  if (dbType === "spanner") return spannerObjectTreeSchema(schema);
  if (schema) return schema;
  return isSchemaAware(dbType) ? database : undefined;
}

export function isSingleDatabase(dbType?: DatabaseType): boolean {
  return !!dbType && SINGLE_DATABASE_TYPES.has(dbType);
}

export function supportsClearableQuerySchema(dbType?: DatabaseType): boolean {
  return !!dbType && CLEARABLE_QUERY_SCHEMA_TYPES.has(dbType);
}

/**
 * ZooKeeper has no query surface: its agent implements only kv_* operations,
 * so the sidebar "new query" flow would call list-databases and fail
 * (issue #8215). It is excluded alongside the other specialized surfaces
 * (nacos, consul, hbase, etcd) whose connection workbench replaces query tabs.
 *
 * The message-queue surfaces (`mq` — Pulsar/Kafka/RocketMQ/RabbitMQ — and
 * `mqtt`) belong to the same group: brokers have no SQL engine, and their
 * workbench is the MQ/MQTT admin tab. The sidebar entry used to open a plain
 * SQL editor against a broker (issue #8415).
 *
 * Meilisearch exposes its own index search and management workspaces rather
 * than a general-purpose SQL query surface, so the generic sidebar action is
 * hidden there as well (issue #9609).
 */
export function supportsConnectionQueryActions(dbType?: DatabaseType): boolean {
  return dbType !== "nacos" && dbType !== "consul" && dbType !== "hbase" && dbType !== "etcd" && dbType !== "zookeeper" && dbType !== "plugin" && dbType !== "mq" && dbType !== "mqtt" && dbType !== "meilisearch" && dbType !== "salesforce";
}

/**
 * Whether the current product surface exposes a query execution path for the
 * database type. This is intentionally distinct from sqlFileExecution:
 * document/vector/key-value editors can execute commands from a query tab
 * even when importing a SQL file is not supported.
 */
export function supportsQueryExecution(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "queryExecution");
}

/**
 * The AI assistant currently builds its context from database/table metadata.
 * Connection-only query targets (for example etcd and ZooKeeper) do not expose
 * that hierarchy, so they must not be offered by sidebar "Add to AI" actions.
 */
export function supportsAiAssistantContext(dbType?: DatabaseType): boolean {
  return supportsQueryExecution(dbType) && !usesConnectionOnlyQueryTarget(dbType) && dbType !== "nebula";
}

export function supportsConnectionScopedQueryExecution(dbType?: DatabaseType): boolean {
  return supportsRegisteredConnectionScopedQueryExecution(dbType);
}

/**
 * Query surfaces whose target is the connection itself and which do not expose
 * a database namespace to select. Keep this separate from
 * supportsConnectionScopedQueryExecution: document/vector stores may execute
 * without a selected database while still exposing database-like namespaces
 * (for example indexes or collections) for browsing and target selection.
 */
export function usesConnectionOnlyQueryTarget(dbType?: DatabaseType): boolean {
  return usesRegisteredConnectionOnlyQueryTarget(dbType);
}

/**
 * Database-like namespaces exposed by connection-scoped document/vector
 * query surfaces. This is the extension point for drivers whose query target
 * is still selected from a database/index list rather than from SQL metadata.
 */
export function supportsQueryTargetDatabaseListing(dbType?: DatabaseType): boolean {
  return supportsRegisteredQueryTargetDatabaseListing(dbType);
}

export function usesFetchFirst(dbType?: DatabaseType): boolean {
  return !!dbType && FETCH_FIRST_TYPES.has(dbType);
}

export function supportsSqlFileExecution(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "sqlFileExecution");
}

const NON_SQL_IN_LIST_PASTE_TYPES = new Set<DatabaseType>(["neo4j", "nebula"]);

export function supportsSqlInListPaste(dbType?: DatabaseType): boolean {
  if (!dbType) return true;
  return supportsSqlFileExecution(dbType) && !NON_SQL_IN_LIST_PASTE_TYPES.has(dbType);
}

export function supportsQueryEditorBlockComments(dbType?: DatabaseType): boolean {
  if (!dbType) return true;
  return supportsSqlFileExecution(dbType);
}

export function supportsSchemaDiagram(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "diagram");
}

/** Relational engines that can list tables and columns. Independent of diagram support. */
export function supportsDataDictionary(dbType?: DatabaseType): boolean {
  return dbType !== "nebula" && supportsDatabaseFeature(dbType, "metadataBrowse");
}

export function supportsDatabaseSearch(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "schemaSearch");
}

export function supportsTableImport(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "tableImport");
}

export function supportsTableStructureEditing(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "tableStructureEdit") && canEditTableStructure(dbType);
}

export function supportsDatabaseCreation(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "databaseCreate");
}

export function supportsFieldLineage(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "fieldLineage");
}

export function supportsTransfer(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "dataTransfer");
}

export function supportsDriverManagement(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "driverManagement");
}

export function supportsObjectBrowser(dbType?: DatabaseType): boolean {
  return supportsDatabaseFeature(dbType, "objectBrowser");
}

export function supportsPlDebugRoutine(dbType?: DatabaseType): boolean {
  return dbType === "oracle" || dbType === "oceanbase-oracle";
}

export function supportsConnectionDatabaseBrowser(dbType?: DatabaseType): boolean {
  // MongoDB reuses the object browser for collections, not the SQL database list.
  //
  // Message brokers (`mq` — Kafka/Pulsar/RocketMQ/RabbitMQ/NATS, separated only by
  // driver_profile) keep the objectBrowser capability for their tenant/topic tree,
  // but they expose no database namespace: the connection-level browser tab listed
  // nothing and rendered "no databases found" (issue #8515). Their workbench is the
  // MQ admin tab instead. MQTT is already excluded: it has no objectBrowser at all.
  return supportsObjectBrowser(dbType) && dbType !== "mongodb" && dbType !== "mq";
}

export function supportsObjectBrowserTreeNode(dbType: DatabaseType | undefined, nodeType: TreeNodeType): boolean {
  if (!supportsObjectBrowser(dbType)) return false;
  if (dbType === "mongodb") return nodeType === "mongo-db";
  if (nodeType === "database" && usesDatabaseObjectTreeMode(dbType)) return true;
  if (nodeType === "database" && isSchemaAware(dbType) && dbType !== "sqlserver") return false;
  return nodeType === "database" || nodeType === "schema" || nodeType === "object-browser";
}

export function supportsTableTruncate(dbType?: DatabaseType): boolean {
  return (
    !!dbType &&
    dbType !== "impala" &&
    dbType !== "sqlite" &&
    dbType !== "rqlite" &&
    dbType !== "turso" &&
    dbType !== "cloudflare-d1" &&
    dbType !== "duckdb" &&
    dbType !== "influxdb" &&
    dbType !== "influxdb3" &&
    dbType !== "victoriametrics" &&
    dbType !== "manticoresearch" &&
    dbType !== "salesforce" &&
    dbType !== "neo4j" &&
    dbType !== "nebula"
  );
}

export function supportsTableVacuum(dbType?: DatabaseType): boolean {
  return !!dbType && PG_VACUUM_TYPES.has(dbType);
}

export function usesPostgresLikeStructureCopy(dbType?: DatabaseType): boolean {
  return !!dbType && PG_LIKE_STRUCTURE_TYPES.has(dbType);
}

/**
 * PostgreSQL-protocol connections whose native driver can page a sidebar table
 * list by top-level relation and append each page's partition descendants
 * (`list_table_roots_page_core`). GaussDB's external M/JDBC driver still pages
 * rows itself, so it keeps the row-based cursor.
 */
const PARTITION_ROOT_PAGED_TABLE_TYPES: ReadonlySet<DatabaseType> = new Set(["postgres", "redshift", "gaussdb", "kwdb", "opengauss"]);

export function pagesTablePartitionsWithRootPage(connection?: Pick<ConnectionConfig, "db_type" | "driver_profile"> | null): boolean {
  if (!connection || !PARTITION_ROOT_PAGED_TABLE_TYPES.has(connection.db_type)) return false;
  return !(connection.db_type === "gaussdb" && connection.driver_profile?.toLowerCase() === "gaussdb-m");
}

/**
 * TDengine's sidebar table group lists only super tables and ordinary tables. A
 * super table can own a huge number of child tables, so those are paged in when
 * the super table is expanded instead of being part of the database-level list.
 */
export function loadsChildTablesOnDemand(connection?: Pick<ConnectionConfig, "db_type"> | null): boolean {
  return connection?.db_type === "tdengine";
}

const TRANSACTION_SUPPORTED_TYPES: readonly string[] = ["postgres", "gaussdb", "opengauss", "mysql", "oracle", "jdbc", "oceanbase-oracle", "dameng", "sqlserver", "kingbase", "highgo"];

/** Oracle-family databases, kept ONLY for the Oracle-specific ALTER SESSION SET
 *  CURRENT_SCHEMA compensation in queryStore. Do not use for toolbar/dirty-bit
 *  gating — that is {@link usesProvenReadOnlyStickyTransactionState} so MySQL and
 *  PostgreSQL participate without dragging Oracle schema-change compensation in. */
const ORACLE_STICKY_TRANSACTION_TYPES: ReadonlySet<string> = new Set(["oracle", "oceanbase-oracle"]);

/** Databases whose manual-transaction toolbar hides Commit/Rollback until an
 *  unproven statement dirties the session. Mirrors the Rust proof gate
 *  (crates/dbx-core/src/query/mod.rs + sql_risk.rs `prove_read_only_for_database`).
 *  Every member must also be in TRANSACTION_SUPPORTED_TYPES above: a database
 *  cannot reach manual mode (and this UX) without explicit transaction control
 *  (#9018). The PostgreSQL family (PostgreSQL, GaussDB, openGauss, Kingbase) and
 *  MySQL use the strict `sql_risk` proof; Oracle keeps its lexical classifier;
 *  Dameng shares the Oracle-like proof but fails closed on unparseable SQL.
 *  Family members like doris join only when their transaction support lands. */
const PROVEN_READ_ONLY_STICKY_TYPES: ReadonlySet<string> = new Set(["oracle", "oceanbase-oracle", "mysql", "postgres", "gaussdb", "opengauss", "kingbase", "dameng"]);

/**
 * Returns true if the given database type supports explicit transaction control
 * (i.e. toggling between auto-commit and manual transaction mode via BEGIN/COMMIT).
 */
export function supportsTransaction(dbType?: string, connectionType?: DatabaseType): boolean {
  // Multi-database execution groups targets by dialect but opens transactions through the JDBC plugin.
  if (dbType === "redshift" && connectionType === "jdbc") return true;
  return !!dbType && TRANSACTION_SUPPORTED_TYPES.includes(dbType);
}

// Engines confirmed to reject SELECT projection aliases inside HAVING (they
// resolve only source columns there): the PostgreSQL family (PostgreSQL,
// Redshift, Kingbase, HighGo, UXDB, Vastbase, GaussDB, openGauss, KwDB), SQL
// Server, DB2, the Oracle family (Oracle, OceanBase Oracle mode, Yashandb,
// Dameng, Oscar, Xugu), Informix, Firebird, Exasol, Trino, and PrestoSQL.
// Everything else — including Spark, Databricks, Hive-family engines, and
// Snowflake, which all resolve SELECT aliases in HAVING — keeps the
// permissive behavior, mirroring DBeaver's permissive-default
// ProjectionAliasVisibilityScope with a deny list of known rejecters.
const HAVING_ALIAS_REJECTED_DATABASE_TYPES: ReadonlySet<string> = new Set([
  "postgres",
  "redshift",
  "kingbase",
  "highgo",
  "uxdb",
  "vastbase",
  "gaussdb",
  "opengauss",
  "kwdb",
  "sqlserver",
  "db2",
  "oracle",
  "oceanbase-oracle",
  "yashandb",
  "dameng",
  "oscar",
  "xugu",
  "informix",
  "firebird",
  "exasol",
  "trino",
  "prestosql",
]);

/**
 * Returns true when the engine rejects SELECT alias references from the
 * HAVING clause, so alias completion hides there and the "Unknown column"
 * diagnostic keeps flagging a projected alias used in HAVING. Unknown or
 * unlisted database types stay permissive.
 */
export function rejectsAliasReferenceInHaving(dbType?: string): boolean {
  return !!dbType && HAVING_ALIAS_REJECTED_DATABASE_TYPES.has(dbType);
}

/**
 * Returns true if the database type participates in Oracle's schema-change
 * compensation under manual transactions. Toolbar/dirty-bit gating must use
 * `usesProvenReadOnlyStickyTransactionState` instead.
 */
export function usesOracleStickyTransactionState(dbType?: string): boolean {
  return !!dbType && ORACLE_STICKY_TRANSACTION_TYPES.has(dbType);
}

/**
 * Returns true if the database type uses the sticky manual-transaction UX:
 * commit/rollback hidden while the session is clean (no unproven statement).
 */
export function usesProvenReadOnlyStickyTransactionState(dbType?: string): boolean {
  return !!dbType && PROVEN_READ_ONLY_STICKY_TYPES.has(dbType);
}

/**
 * Default auto-commit mode when opening a query tab for the given database type.
 * Query tabs default to auto-commit; users can explicitly switch to manual transactions.
 *
 * When the user has configured `manual` as their default, manual mode only applies to
 * databases that actually support explicit transaction control — otherwise the tab is
 * forced back to auto-commit so it does not start in an unsupported state. (For
 * non-transaction databases, `queryStore` also forces auto-commit on first execution,
 * but that would leave the new tab's initial state misleading; gating here avoids that.)
 *
 * The `defaultMode` selector is the user-configured default (Settings > Editor);
 * it is supplied by the caller rather than read here so this module stays free of
 * any Pinia store dependency.
 */
export function defaultAutoCommitForDbType(dbType: string | undefined, defaultMode: "auto" | "manual" = "auto"): boolean {
  if (defaultMode !== "manual") return true;
  return !supportsTransaction(dbType);
}
