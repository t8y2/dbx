import type { DatabaseType } from "@/types/database";
import type { OracleRoutineKind } from "@/types/schemaDiff";

export type SidebarObjectKind = "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | "PROCEDURE" | "FUNCTION" | "FUNCTION_INTERNAL" | "FUNCTION_UDF" | "TRIGGER" | "EVENT" | "SEQUENCE" | "INDEX" | "SYNONYM" | "JOB" | "PACKAGE" | "PACKAGE_BODY" | "TYPE" | "TYPE_BODY";

export interface DatabaseObjectCapabilities {
  sidebarObjects: SidebarObjectKind[];
  sourceReadable: SidebarObjectKind[];
  executable: SidebarObjectKind[];
}

const TABLE_VIEW_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW"];
const TABLE_VIEW_MV_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW"];

const ROUTINE_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "PROCEDURE", "FUNCTION"];
const MYSQL_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "EVENT"];

// PostgreSQL-family databases with a verified pg_type listing path. TYPE only
// covers user-created types (enum/domain/composite/range/multirange/base);
// relation auto-generated row types stay hidden.
const POSTGRES_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "SEQUENCE", "TYPE"];
const OPENGAUSS_A_OBJECTS: SidebarObjectKind[] = [...POSTGRES_OBJECTS, "PACKAGE", "PACKAGE_BODY"];

// KWDB is routed through the PostgreSQL pool but its pg_type catalog
// compatibility is not verified yet, so it stays on the pre-TYPE object set.
const POSTGRES_NO_TYPE_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "SEQUENCE"];

// Kingbase and Vastbase agents support the same user-defined type listing via
// their own metadata query, and their sequences are read from the PostgreSQL
// catalogs over the agent connection (t8y2/dbx#9016). Kingbase additionally has
// a verified schema-trigger path; keep Vastbase separate until its Agent
// exposes the same parent-table-aware metadata contract.
const KINGBASE_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "TYPE"];
const VASTBASE_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "SEQUENCE", "TYPE"];
// Vastbase G100 in Oracle-compatible mode keeps packages in gs_package, the same
// catalog openGauss uses, so the A-mode tree advertises both package objects
// (t8y2/dbx#15359).
const VASTBASE_A_OBJECTS: SidebarObjectKind[] = [...VASTBASE_OBJECTS, "PACKAGE", "PACKAGE_BODY"];

const POSTGRES_LIKE_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION"];
// HighGo V9 runs the IvorySQL kernel; in Oracle-compatible mode it exposes
// sequences plus Oracle-style packages and synonyms through the sys.* views.
const HIGHGO_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "SEQUENCE", "PACKAGE", "PACKAGE_BODY", "SYNONYM"];
const ORACLE_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "INDEX", "SYNONYM", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY"];
const OCEANBASE_ORACLE_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "INDEX", "SYNONYM", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY"];
const DAMENG_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "MATERIALIZED_VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "INDEX", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY"];

export function supportsSchemaIndexManagement(dbType?: DatabaseType): boolean {
  return dbType === "oracle" || dbType === "oceanbase-oracle" || dbType === "dameng";
}

// MySQL-family servers keep leading/trailing spaces inside quoted identifiers
// (`\` orders \`` is a different table from `\`orders\``). Table-like rows from
// these databases must carry the driver-reported name byte-for-byte, otherwise
// the sidebar, object browser and later ALTER statements address the wrong
// table (#14905). Other dialects keep the historical normalized name.
const EXACT_TABLE_IDENTIFIER_DATABASES = new Set<DatabaseType>(["mysql", "doris", "starrocks", "goldendb"]);

export function isTableLikeObjectKind(objectKind?: string | null): boolean {
  if (!objectKind) return false;
  const normalized = objectKind
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  return normalized === "TABLE" || normalized === "VIEW" || normalized === "MATERIALIZED_VIEW";
}

/**
 * Whether a table-like object's driver-reported name and schema must be kept
 * exactly as returned (only emptiness-trimmed) instead of normalized.
 * `objectKind` must already be a normalized sidebar kind (TABLE/VIEW/
 * MATERIALIZED_VIEW); callers pass the result of `normalizeSidebarObjectKind`.
 */
export function preservesExactTableIdentifier(dbType?: DatabaseType, objectKind?: string | null): boolean {
  return !!dbType && EXACT_TABLE_IDENTIFIER_DATABASES.has(dbType) && isTableLikeObjectKind(objectKind);
}
const XUGU_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "PROCEDURE", "FUNCTION", "TRIGGER", "SEQUENCE", "SYNONYM", "PACKAGE", "PACKAGE_BODY", "TYPE", "TYPE_BODY"];
const FIREBIRD_OBJECTS: SidebarObjectKind[] = ["TABLE", "VIEW", "PROCEDURE", "FUNCTION_INTERNAL", "FUNCTION_UDF", "TRIGGER", "SEQUENCE", "INDEX", "PACKAGE"];
const PACKAGE_MEMBER_EXPANSION_DATABASES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "xugu", "highgo"]);

const DATABASE_TYPE_OBJECTS = new Map<DatabaseType, SidebarObjectKind[]>([
  // postgres
  ["postgres", POSTGRES_OBJECTS],
  ["gaussdb", POSTGRES_OBJECTS],
  ["kwdb", POSTGRES_NO_TYPE_OBJECTS],
  ["opengauss", POSTGRES_OBJECTS],
  // postgres like
  ["kingbase", KINGBASE_OBJECTS],
  ["highgo", HIGHGO_OBJECTS],
  ["uxdb", POSTGRES_LIKE_OBJECTS],
  ["vastbase", VASTBASE_OBJECTS],
  ["redshift", POSTGRES_LIKE_OBJECTS],
  // oracle
  ["oracle", ORACLE_OBJECTS],
  ["dameng", DAMENG_OBJECTS],
  ["oceanbase-oracle", OCEANBASE_ORACLE_OBJECTS],
  ["xugu", XUGU_OBJECTS],
  ["sundb", [...ROUTINE_OBJECTS, "SEQUENCE"]],
  ["firebird", FIREBIRD_OBJECTS],
  ["mysql", MYSQL_OBJECTS],
  // Explicit entry so schema-diff routine gating can opt in without relying on the
  // unknown-type ROUTINE_OBJECTS fallback. Keep the same object set the fallback
  // already used (no TRIGGER/SEQUENCE expansion in this change).
  ["sqlserver", ROUTINE_OBJECTS],
  // table and view
  ["sqlite", TABLE_VIEW_OBJECTS],
  ["rqlite", TABLE_VIEW_OBJECTS],
  ["turso", TABLE_VIEW_OBJECTS],
  ["cloudflare-d1", TABLE_VIEW_OBJECTS],
  ["duckdb", TABLE_VIEW_OBJECTS],
  ["clickhouse", TABLE_VIEW_OBJECTS],
  ["gbase8s", TABLE_VIEW_OBJECTS],
  // Informix lists procedures/functions from sysprocedures natively, so keep
  // the routine-capable set here instead of the TABLE/VIEW-only one.
  ["informix", ROUTINE_OBJECTS],
  // Doris: backend listing path still uses the generic SHOW TABLES path (see
  // `list_tables_once` for `PoolKind::Mysql` in crates/dbx-core/src/schema/mod.rs)
  // and lacks a MV classifier. Keep Doris on TABLE_VIEW_OBJECTS until a
  // Doris-specific MV listing/classification lands, otherwise the UI advertises
  // MV support that the backend cannot route.
  ["doris", TABLE_VIEW_OBJECTS],
  ["starrocks", TABLE_VIEW_MV_OBJECTS],
  // Inceptor/Hive routines can be listed via JDBC plugin fallbacks (system.procedures_v/functions_v).
  ["hive", ROUTINE_OBJECTS],
  // ArgoDB (Transwarp) shares the Hive agent; its catalog views
  // (system.procedures_v / system.functions_v) expose routines natively.
  ["argo", ROUTINE_OBJECTS],
  ["transwarp", ["TABLE", "VIEW", "PROCEDURE", "FUNCTION", "PACKAGE", "PACKAGE_BODY"]],
  ["kyuubi", TABLE_VIEW_OBJECTS],
  ["impala", TABLE_VIEW_OBJECTS],
  ["spark", TABLE_VIEW_OBJECTS],
  ["trino", TABLE_VIEW_OBJECTS],
  ["prestosql", TABLE_VIEW_OBJECTS],
  ["cassandra", TABLE_VIEW_OBJECTS],
  ["bigquery", TABLE_VIEW_OBJECTS],
  // Cloud Spanner has no triggers, routines, sequences, or synonyms; without an
  // explicit entry the sidebar would fall back to ROUTINE_OBJECTS.
  ["spanner", TABLE_VIEW_OBJECTS],
  ["kylin", TABLE_VIEW_OBJECTS],
  ["ignite", TABLE_VIEW_OBJECTS],
  ["ignite3", TABLE_VIEW_OBJECTS],
  ["tdengine", TABLE_VIEW_OBJECTS],
  ["cnosdb", TABLE_VIEW_OBJECTS],
  ["iotdb", TABLE_VIEW_OBJECTS],
  ["neo4j", TABLE_VIEW_OBJECTS],
  ["nebula", TABLE_VIEW_OBJECTS],
  // others
  ["influxdb", ["TABLE"]],
  ["influxdb3", ["TABLE"]],
  ["victoriametrics", ["TABLE"]],
  ["hbase", ["TABLE"]],
  ["salesforce", ["TABLE"]],
  ["questdb", ["TABLE", "VIEW", "MATERIALIZED_VIEW"]],
  ["manticoresearch", ["TABLE", "FUNCTION"]],
  ["databend", ["TABLE", "VIEW", "PROCEDURE"]],
]);
/**
 * Whether a kind is readable as object source for the given connection type.
 * TYPE/TYPE_BODY have source getters on Oracle-family databases and Xugu;
 * PostgreSQL-family databases list types without a CREATE TYPE getter.
 */
function isSourceReadableObjectKind(kind: SidebarObjectKind, dbType?: DatabaseType): boolean {
  if (kind === "TABLE" || kind === "INDEX") return false;
  if (kind === "TYPE" || kind === "TYPE_BODY") return supportsTypeObjectSource(dbType);
  return true;
}

export function databaseObjectCapabilities(dbType?: DatabaseType, compatibilityMode?: string): DatabaseObjectCapabilities {
  const sidebarObjects = sidebarObjectKindsForDatabase(dbType, compatibilityMode);
  return {
    sidebarObjects,
    sourceReadable: sidebarObjects.filter((kind) => isSourceReadableObjectKind(kind, dbType)),
    executable: sidebarObjects.filter((kind) => kind === "PROCEDURE"),
  };
}

const SCHEMA_DIFF_ROUTINE_KINDS = ["PROCEDURE", "FUNCTION"] as const;

/** Same-dialect families with verified list_objects + get_object_source (or PG catalog) paths. */
const SCHEMA_DIFF_ROUTINE_FAMILY = new Map<DatabaseType, "postgres" | "mysql" | "sqlserver" | "oracle" | "oceanbase-oracle">([
  ["postgres", "postgres"],
  ["opengauss", "postgres"],
  ["gaussdb", "postgres"],
  ["kwdb", "postgres"],
  ["kingbase", "postgres"],
  ["highgo", "postgres"],
  ["uxdb", "postgres"],
  ["vastbase", "postgres"],
  ["redshift", "postgres"],
  ["mysql", "mysql"],
  ["sqlserver", "sqlserver"],
  ["oracle", "oracle"],
  ["oceanbase-oracle", "oceanbase-oracle"],
]);

/** Only the new Oracle JDBC path consumes inferred product identity here; do
 * not broaden the existing generic-JDBC or other engine comparison contracts. */
export function schemaDiffRoutineProductType(rawType?: string, productType?: string): DatabaseType | undefined {
  return (rawType === "jdbc" && (productType === "oracle" || productType === "oceanbase-oracle") ? productType : rawType) as DatabaseType | undefined;
}

/**
 * Schema Diff routine compare is limited to an allowlist of same-dialect families.
 * Sidebar may list routines for more engines (oracle/hive/…); those stay out of
 * schema-diff until a verified compare path lands. Cross-family pairs never match.
 */
export function supportsSchemaDiffRoutines(dbType?: DatabaseType): boolean {
  if (!dbType || !SCHEMA_DIFF_ROUTINE_FAMILY.has(dbType)) return false;
  const { sidebarObjects, sourceReadable } = databaseObjectCapabilities(dbType);
  return SCHEMA_DIFF_ROUTINE_KINDS.some((kind) => sidebarObjects.includes(kind) && sourceReadable.includes(kind));
}

export function schemaDiffRoutineObjectTypes(dbType?: DatabaseType, requestedKinds: readonly OracleRoutineKind[] = SCHEMA_DIFF_ROUTINE_KINDS): OracleRoutineKind[] {
  if (!supportsSchemaDiffRoutines(dbType)) return [];
  const { sidebarObjects, sourceReadable } = databaseObjectCapabilities(dbType);
  const kinds: OracleRoutineKind[] = dbType === "oracle" || dbType === "oceanbase-oracle" ? [...SCHEMA_DIFF_ROUTINE_KINDS, "PACKAGE", "PACKAGE_BODY"] : [...SCHEMA_DIFF_ROUTINE_KINDS];
  return kinds.filter((kind) => requestedKinds.includes(kind) && sidebarObjects.includes(kind) && sourceReadable.includes(kind));
}

export function schemaDiffRoutineObjectTypesIntersection(sourceDbType?: DatabaseType, targetDbType?: DatabaseType, requestedKinds?: readonly OracleRoutineKind[]): OracleRoutineKind[] {
  if (!sourceDbType || !targetDbType) return [];
  const sourceFamily = SCHEMA_DIFF_ROUTINE_FAMILY.get(sourceDbType);
  const targetFamily = SCHEMA_DIFF_ROUTINE_FAMILY.get(targetDbType);
  if (!sourceFamily || !targetFamily) return [];
  const sourceTypes = new Set(schemaDiffRoutineObjectTypes(sourceDbType, requestedKinds));
  const shared = schemaDiffRoutineObjectTypes(targetDbType, requestedKinds).filter((kind) => sourceTypes.has(kind));
  if (sourceFamily === targetFamily) return shared;
  if ((sourceFamily === "oracle" || sourceFamily === "oceanbase-oracle") && (targetFamily === "oracle" || targetFamily === "oceanbase-oracle")) return shared.filter((kind) => kind === "PACKAGE" || kind === "PACKAGE_BODY");
  return [];
}

export function sidebarObjectKindsForDatabase(dbType?: DatabaseType, compatibilityMode?: string): SidebarObjectKind[] {
  if (!dbType) return [...TABLE_VIEW_OBJECTS];
  const mode = compatibilityMode?.trim().toUpperCase();
  const inOracleMode = mode === "A";
  if (dbType === "opengauss" && inOracleMode) return [...OPENGAUSS_A_OBJECTS];
  // The Vastbase agent reports both the server's raw value (A, O, ORA, ORACLE)
  // and, for connections that already normalised it, "oracle".
  if (dbType === "vastbase" && (inOracleMode || mode === "O" || mode === "ORA" || mode === "ORACLE")) {
    return [...VASTBASE_A_OBJECTS];
  }
  return DATABASE_TYPE_OBJECTS.get(dbType) ?? [...ROUTINE_OBJECTS];
}

/**
 * Whether a connection's TYPE tree nodes may be opened as object source.
 *
 * Xugu has a real TYPE/TYPE_BODY source implementation. PostgreSQL-family
 * databases only list user-defined types this cycle; their CREATE TYPE DDL has
 * no unified catalog getter, so opening source would error. Callers must gate
 * the source action (single/double click, context menu, shortcuts) on this
 * before dispatching getObjectSource.
 */
export function supportsTypeObjectSource(dbType?: DatabaseType): boolean {
  return dbType === "oracle" || dbType === "oceanbase-oracle" || dbType === "dameng" || dbType === "xugu";
}

export function supportsOracleFamilyTypeManagement(dbType?: DatabaseType): boolean {
  return dbType === "oracle" || dbType === "oceanbase-oracle" || dbType === "dameng";
}

export function isOracleFamilyTypeSource(dbType: DatabaseType | undefined, objectType: string | undefined): boolean {
  return supportsOracleFamilyTypeManagement(dbType) && (objectType === "TYPE" || objectType === "TYPE_BODY");
}

/** 序列源码页可写：保存语义是 ALTER SEQUENCE（不重建、不重置当前值）。 */
export function supportsSequenceSourceEditing(dbType?: DatabaseType): boolean {
  return dbType === "oceanbase-oracle" || dbType === "highgo";
}

/**
 * 触发器源码 tab 可以写回数据库的方言：MySQL 系的保存语句由后端生成
 * DROP+CREATE（MySQL 没有 CREATE OR REPLACE TRIGGER），Oracle 系走专门的
 * 触发器源码动作；其它方言的保存语义尚未适配，源码 tab 保持只读（#14489）。
 */
export function isTriggerSourceSaveSupported(dbType: DatabaseType | undefined): boolean {
  return dbType === "mysql" || dbType === "goldendb" || dbType === "oracle" || dbType === "oceanbase-oracle" || dbType === "dameng";
}

export type CustomTypeCapabilities = {
  details: boolean;
  members: boolean;
  ddl: boolean;
};

const VERIFIED_CUSTOM_TYPE_DATABASES = new Set<DatabaseType>(["postgres", "opengauss", "gaussdb", "kingbase", "vastbase", "oracle", "oceanbase-oracle", "dameng"]);
const ORACLE_TYPE_ATTRIBUTE_DATABASES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "dameng"]);
const CUSTOM_TYPE_DDL_DATABASES = new Set<DatabaseType>(["postgres", "opengauss", "gaussdb", "kingbase", "vastbase"]);

/**
 * Whether a connection may open read-only custom type details (phase 2).
 * Kept separate from the listing capability so a future per-kind DDL toggle
 * can be introduced without touching the object-list sets.
 */
export function customTypeCapabilities(dbType?: DatabaseType): CustomTypeCapabilities {
  const supported = !!dbType && VERIFIED_CUSTOM_TYPE_DATABASES.has(dbType);
  const hasDdl = !!dbType && CUSTOM_TYPE_DDL_DATABASES.has(dbType);
  return { details: supported, members: supported, ddl: hasDdl };
}

export function supportsOracleTypeAttributeExpansion(dbType?: DatabaseType): boolean {
  return !!dbType && ORACLE_TYPE_ATTRIBUTE_DATABASES.has(dbType);
}

export function supportsPackageMemberExpansion(dbType?: DatabaseType, compatibilityMode?: string): boolean {
  return !!dbType && (PACKAGE_MEMBER_EXPANSION_DATABASES.has(dbType) || (dbType === "opengauss" && compatibilityMode?.trim().toUpperCase() === "A"));
}

export function normalizeSidebarObjectKind(type: string): SidebarObjectKind {
  const value = type.toUpperCase();
  const normalized = value.replace(/[\s-]+/g, "_");
  if (normalized.includes("FUNCTION_INTERNAL")) return "FUNCTION_INTERNAL";
  if (normalized.includes("FUNCTION_UDF")) return "FUNCTION_UDF";
  if (normalized.includes("PACKAGE_BODY")) return "PACKAGE_BODY";
  if (normalized.includes("TYPE_BODY")) return "TYPE_BODY";
  if (normalized.includes("PACKAGE")) return "PACKAGE";
  if (normalized.includes("TRIGGER")) return "TRIGGER";
  if (normalized.includes("EVENT")) return "EVENT";
  if (normalized.includes("TYPE")) return "TYPE";
  if (normalized.includes("MATERIALIZED_VIEW")) return "MATERIALIZED_VIEW";
  if (value.includes("VIEW")) return "VIEW";
  if (value.includes("SEQ")) return "SEQUENCE";
  if (value.includes("SYNONYM")) return "SYNONYM";
  if (value.includes("JOB")) return "JOB";
  if (value.includes("PROC")) return "PROCEDURE";
  if (value.includes("FUNC")) return "FUNCTION";
  if (value.includes("INDEX")) return "INDEX";
  return "TABLE";
}
