import type { ColumnInfo, ConnectionConfig, DatabaseType, ForeignKeyInfo, IndexInfo, QueryResult, TriggerInfo } from "@/types/database";
import * as api from "@/lib/backend/api";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { createColumnDrafts, createForeignKeyDrafts, createIndexDrafts, createTriggerDrafts } from "@/lib/table/tableStructureEditorState";
import type { BuildTableStructureChangeSqlOptions } from "@/lib/table/tableStructureEditorSql";
import { tableDataCopyColumnOptions } from "@/lib/table/tableClipboard";
import { isMissingKingbaseCatalogOid, isUnsupportedKingbaseTableComment } from "./kingbaseCatalogCompatibility";
import { effectiveDatabaseTypeForConnection, type JdbcDialectConnection } from "./jdbcDialect";
import { buildOceanbaseTableClone, type OceanbaseTableClone } from "./oceanbaseTableClone";
import { isSystemSchemaName } from "./visibleDatabases";
import { isNativePostgresProfile } from "@/lib/connection/postgresProfile";

export interface DropObjectSqlOptions {
  databaseType?: DatabaseType;
  objectType: "TABLE" | "VIEW" | "MATERIALIZED_VIEW" | "PROCEDURE" | "FUNCTION" | "EVENT" | "TRIGGER" | "SEQUENCE" | "PACKAGE" | "PACKAGE_BODY" | "TYPE" | "TYPE_BODY";
  schema?: string | null;
  name: string;
  signature?: string | null;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
}

export interface TableAdminSqlOptions {
  databaseType?: DatabaseType;
  schema?: string | null;
  tableName: string;
  cascade?: boolean;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
  /** The relation is a foreign table (PostgreSQL `relkind = 'f'`). PostgreSQL rejects `DROP TABLE`
   * for those and needs `DROP FOREIGN TABLE`, so the drop statement follows the relation kind. */
  foreignTable?: boolean;
}

/**
 * Table admin SQL options for one Object Browser row.
 *
 * Lives here rather than inline in the component so the row → statement mapping is
 * testable without mounting the browser. The foreign-table flag must come from the
 * row's preserved `foreignTable` field, never from `row.type`: the row type
 * normalizer folds a PostgreSQL foreign table into "TABLE", so a type check would
 * miss it and the drop would fall back to `DROP TABLE`, which the server rejects
 * (#14717 review).
 */
export function tableAdminSqlOptionsForRow(options: { row: { name: string; schema?: string | null; foreignTable?: boolean }; databaseType?: DatabaseType; schema?: string | null; identifierQuote?: string; cascade?: boolean }): TableAdminSqlOptions {
  const result: TableAdminSqlOptions = {
    databaseType: options.databaseType,
    schema: options.schema,
    tableName: options.row.name,
    identifierQuote: options.identifierQuote,
  };
  if (options.cascade) result.cascade = true;
  if (options.row.foreignTable) result.foreignTable = true;
  return result;
}

export interface VacuumTableSqlOptions {
  databaseType?: DatabaseType;
  schema?: string | null;
  tableName: string;
  full?: boolean;
  analyze?: boolean;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
}

export interface MysqlAutoIncrementSqlOptions {
  databaseType: DatabaseType;
  driverProfile?: string | null;
  schema?: string | null;
  tableName: string;
  value: string;
}

export type TableChildObjectType = "COLUMN" | "INDEX" | "FOREIGN_KEY" | "TRIGGER";

export interface DropTableChildObjectSqlOptions {
  databaseType?: DatabaseType;
  objectType: TableChildObjectType;
  schema?: string | null;
  tableName: string;
  name: string;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
}

export interface DatabaseNameSqlOptions {
  databaseType?: DatabaseType;
  name: string;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
  /** Evict other sessions before dropping. SQL Server refuses `DROP DATABASE` while any other
   * session sits in the database (Msg 3702); see `supportsDropDatabaseCloseConnections`. */
  closeExistingConnections?: boolean;
}

export interface SchemaNameSqlOptions {
  databaseType?: DatabaseType;
  name: string;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
}

export interface SchemaCommentSqlOptions extends SchemaNameSqlOptions {
  comment: string;
}

export interface DatabasePropertyEditSqlOptions {
  databaseType?: DatabaseType;
  driverProfile?: string | null;
  target: "database" | "schema";
  name: string;
  charset?: string;
  collation?: string;
  comment?: string;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
}

export interface DuplicateTableStructureSqlOptions {
  databaseType?: DatabaseType;
  schema?: string | null;
  sourceName: string;
  targetName: string;
  tableComment?: string | null;
  columnComments?: Array<{ name: string; comment: string }>;
  /** SQL Server only: source primary-key columns recreated on the clone, because
   * `SELECT ... INTO` copies columns (and IDENTITY) but drops constraints. */
  primaryKeyColumns?: string[];
  /** SQL Server only: pre-computed PK constraint name for the clone (respecting
   * the 128-character identifier limit and source-table index names). */
  primaryKeyConstraintName?: string;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
}

export interface DuplicateTableStructurePlanOptions extends DuplicateTableStructureSqlOptions {
  connectionId: string;
  database: string;
  catalog?: string;
  sourceColumns?: ColumnInfo[];
  copyData?: boolean;
}

export interface DuplicateTableStructurePlan {
  sql: string;
  sourceColumns?: ColumnInfo[];
  executeAsScript: boolean;
  /** True when the clone ran without enough Kingbase metadata to guarantee comment preservation. */
  commentMetadataIncomplete?: boolean;
  oceanbaseClone?: OceanbaseTableClone;
}

export function collectDuplicateTableColumnComments(columns: readonly Pick<ColumnInfo, "name" | "comment">[]): Array<{ name: string; comment: string }> {
  return columns.flatMap((column) => {
    const comment = column.comment;
    return comment?.trim() ? [{ name: column.name, comment }] : [];
  });
}

const ORACLE_LEGACY_IDENTIFIER_LIMIT = 30;
const DAMENG_IDENTIFIER_LIMIT = 128;

function oracleCloneObjectName(targetName: string, kind: string, index: number): string {
  const normalized =
    targetName
      .trim()
      .replace(/[^a-zA-Z0-9_$#]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase() || "TABLE";
  const suffix = `_${kind}${index + 1}`;
  return `${normalized.slice(0, Math.max(1, ORACLE_LEGACY_IDENTIFIER_LIMIT - suffix.length))}${suffix}`;
}

export function oracleDuplicateTableCreateOptions(options: { schema?: string | null; targetName: string; tableComment?: string | null; columns: ColumnInfo[]; indexes: IndexInfo[]; foreignKeys: ForeignKeyInfo[]; triggers: TriggerInfo[] }): BuildTableStructureChangeSqlOptions {
  return {
    databaseType: "oracle",
    schema: options.schema || undefined,
    tableName: options.targetName,
    tableComment: options.tableComment || undefined,
    columns: createColumnDrafts(options.columns, "oracle").map((column, index) => ({
      ...column,
      id: `clone:column:${index}`,
      original: undefined,
      originalPosition: undefined,
    })),
    indexes: createIndexDrafts(options.indexes)
      .filter((index) => !index.isPrimary)
      .map((index, position) => ({
        ...index,
        id: `clone:index:${position}`,
        name: oracleCloneObjectName(options.targetName, "IDX", position),
        nameEdited: true,
        original: undefined,
      })),
    foreignKeys: createForeignKeyDrafts(options.foreignKeys).map((foreignKey, index) => ({
      ...foreignKey,
      id: `clone:foreign-key:${index}`,
      name: oracleCloneObjectName(options.targetName, "FK", index),
      original: undefined,
    })),
    triggers: createTriggerDrafts(options.triggers).map((trigger, index) => ({
      ...trigger,
      id: `clone:trigger:${index}`,
      name: oracleCloneObjectName(options.targetName, "TRG", index),
      original: undefined,
    })),
  };
}

function damengCloneIndexName(targetName: string, index: number): string {
  const normalized =
    targetName
      .trim()
      .replace(/[^\p{L}\p{N}_$#]+/gu, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "")
      .toUpperCase() || "TABLE";
  const suffix = `_IDX${index + 1}`;
  const prefixLength = Math.max(1, DAMENG_IDENTIFIER_LIMIT - Array.from(suffix).length);
  return `${Array.from(normalized).slice(0, prefixLength).join("")}${suffix}`;
}

function isSupportedDamengCloneIndex(index: IndexInfo): boolean {
  if (index.is_primary) return false;
  const indexType = (index.index_type ?? "").trim().toUpperCase();
  if (indexType.includes("INNER") || indexType.includes("INTERNAL")) return false;
  return indexType === "" || indexType === "NORMAL" || indexType === "BITMAP";
}

export function damengDuplicateTableCreateOptions(options: { schema?: string | null; targetName: string; tableComment?: string | null; columns: ColumnInfo[]; indexes: IndexInfo[] }): BuildTableStructureChangeSqlOptions {
  return {
    databaseType: "dameng",
    schema: options.schema || undefined,
    tableName: options.targetName,
    tableComment: options.tableComment || undefined,
    columns: createColumnDrafts(options.columns, "dameng").map((column, index) => ({
      ...column,
      id: `clone:column:${index}`,
      original: undefined,
      originalPosition: undefined,
    })),
    indexes: createIndexDrafts(options.indexes.filter(isSupportedDamengCloneIndex)).map((index, position) => ({
      ...index,
      id: `clone:index:${position}`,
      name: damengCloneIndexName(options.targetName, position),
      nameEdited: true,
      original: undefined,
    })),
    foreignKeys: [],
    triggers: [],
  };
}

/** SQL Server caps identifiers at 128 characters. */
export const SQLSERVER_IDENTIFIER_MAX_LENGTH = 128;

/**
 * Derives the clone's primary-key constraint name from `PK_{target}`, capped at
 * SQL Server's 128-character identifier limit and de-duplicated against the
 * source table's index names (schema-wide constraint names cannot be listed
 * through the table-level index metadata, so a name taken by a *different*
 * table still surfaces as a server-side error the user can act on).
 */
export function sqlServerClonePrimaryKeyConstraintName(indexes: IndexInfo[], targetName: string): string {
  const base = `PK_${targetName}`;
  const taken = new Set(indexes.map((index) => index.name.toLowerCase()));
  let name = base.slice(0, SQLSERVER_IDENTIFIER_MAX_LENGTH);
  let suffix = 2;
  while (taken.has(name.toLowerCase())) {
    const tail = `_${suffix}`;
    name = `${base.slice(0, SQLSERVER_IDENTIFIER_MAX_LENGTH - tail.length)}${tail}`;
    suffix += 1;
  }
  return name;
}

export async function buildDuplicateTableStructurePlan(options: DuplicateTableStructurePlanOptions): Promise<DuplicateTableStructurePlan> {
  if (options.databaseType === "oceanbase-oracle") return buildOceanbaseTableClone(options);
  if (options.databaseType === "oracle") {
    const columnsPromise = options.sourceColumns ? Promise.resolve(options.sourceColumns) : api.getColumns(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog);
    const tableCommentPromise =
      options.tableComment == null
        ? api.getTableComment(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog).catch((error) => {
            console.warn(`Failed to load Oracle table comment for table clone: ${options.sourceName}`, error);
            return null;
          })
        : Promise.resolve(options.tableComment);
    const [columns, indexes, foreignKeys, triggers, tableComment] = await Promise.all([
      columnsPromise,
      api.listIndexes(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog),
      api.listForeignKeys(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog),
      api.listTriggers(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog),
      tableCommentPromise,
    ]);
    const result = await api.buildCreateTableSql(
      oracleDuplicateTableCreateOptions({
        schema: options.schema,
        targetName: options.targetName,
        tableComment,
        columns,
        indexes,
        foreignKeys,
        triggers,
      }),
    );
    if (result.warnings.length > 0 || result.statements.length === 0) {
      throw new Error(result.warnings.join("\n") || "Failed to generate Oracle clone DDL.");
    }
    return { sql: result.statements.join("\n"), sourceColumns: columns, executeAsScript: true };
  }

  if (options.databaseType === "dameng") {
    const columnsPromise = options.sourceColumns ? Promise.resolve(options.sourceColumns) : api.getColumns(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog);
    const [columns, indexes] = await Promise.all([columnsPromise, api.listIndexes(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog)]);
    const result = await api.buildCreateTableSql(
      damengDuplicateTableCreateOptions({
        schema: options.schema,
        targetName: options.targetName,
        tableComment: options.tableComment,
        columns,
        indexes,
      }),
    );
    if (result.warnings.length > 0 || result.statements.length === 0) {
      throw new Error(result.warnings.join("\n") || "Failed to generate Dameng clone DDL.");
    }
    return { sql: result.statements.join("\n"), sourceColumns: columns, executeAsScript: true };
  }

  // `SELECT TOP 0 * INTO` copies columns and the IDENTITY property but drops constraints, so the
  // cloned table silently loses its primary key (t8y2/dbx#8931). Load the source primary key and
  // let the backend append an `ALTER TABLE ... ADD CONSTRAINT ... PRIMARY KEY` for it.
  if (options.databaseType === "sqlserver") {
    const [columns, indexes, tableComment] = await Promise.all([
      options.sourceColumns ? Promise.resolve(options.sourceColumns) : api.getColumns(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog),
      api.listIndexes(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog),
      // The web backend's getTableComment is a throwing placeholder, and SQL Server table lists
      // report `comment: null` for tables without one, so a hard failure would break web cloning.
      options.tableComment == null
        ? api.getTableComment(options.connectionId, options.database, options.schema || "", options.sourceName, options.catalog).catch((error) => {
            console.warn(`Failed to load SQL Server table comment for table clone: ${options.sourceName}`, error);
            return null;
          })
        : Promise.resolve(options.tableComment),
    ]);
    const columnComments = collectDuplicateTableColumnComments(columns);
    const primaryKeyColumns = indexes.find((index) => index.is_primary && index.columns.length > 0)?.columns ?? [];
    const primaryKeyConstraintName = sqlServerClonePrimaryKeyConstraintName(indexes, options.targetName);
    const sql = await buildDuplicateTableStructureSql({
      databaseType: options.databaseType,
      schema: options.schema,
      sourceName: options.sourceName,
      targetName: options.targetName,
      tableComment,
      columnComments,
      primaryKeyColumns,
      primaryKeyConstraintName,
      identifierQuote: options.identifierQuote,
    });
    return { sql, sourceColumns: columns, executeAsScript: primaryKeyColumns.length > 0 || !!tableComment?.trim() || columnComments.length > 0 || duplicateTableStructureRequiresScript(sql) };
  }

  const isKingbase = options.databaseType === "kingbase";
  const copyColumnComments = options.databaseType === "vastbase" || options.databaseType === "oscar" || isKingbase;
  const schema = options.schema || "";
  const columns = options.sourceColumns;
  let commentMetadataIncomplete = false;
  const loadColumns = async () => {
    if (columns || !copyColumnComments) return columns;
    try {
      return await api.getColumns(options.connectionId, options.database, schema, options.sourceName, options.catalog);
    } catch (error) {
      if (isKingbase && !options.copyData && isMissingKingbaseCatalogOid(error)) {
        commentMetadataIncomplete = true;
        return undefined;
      }
      throw error;
    }
  };
  const tableCommentPromise =
    isKingbase && options.tableComment == null
      ? api.getTableComment(options.connectionId, options.database, schema, options.sourceName, options.catalog).catch((error) => {
          if (isUnsupportedKingbaseTableComment(error)) {
            commentMetadataIncomplete = true;
            return null;
          }
          throw error;
        })
      : options.tableComment;
  const [sourceColumns, tableComment] = await Promise.all([loadColumns(), tableCommentPromise]);
  if (isKingbase && options.copyData && tableDataCopyColumnOptions("kingbase", sourceColumns ?? []).columns.length === 0) {
    throw new Error("No writable columns available for table data copy.");
  }
  const sql = await buildDuplicateTableStructureSql({
    databaseType: options.databaseType,
    schema: options.schema,
    sourceName: options.sourceName,
    targetName: options.targetName,
    tableComment,
    columnComments: copyColumnComments ? collectDuplicateTableColumnComments(sourceColumns ?? []) : [],
    identifierQuote: options.identifierQuote,
  });
  return {
    sql,
    sourceColumns,
    executeAsScript: duplicateTableStructureRequiresScript(sql),
    ...(commentMetadataIncomplete ? { commentMetadataIncomplete: true } : {}),
  };
}

export interface CopyTableDataSqlOptions {
  databaseType?: DatabaseType;
  schema?: string | null;
  sourceName: string;
  targetName: string;
  columns?: string[];
  postgresOverridingSystemValue?: boolean;
  sqlserverIdentityInsert?: boolean;
  damengIdentityInsert?: boolean;
  normalizeNewTargetName?: boolean;
  /** Quote character reported by the connected server, for types whose quote is not fixed by the
   * database type alone (Cloud Spanner's two dialects differ). Mirrors `identifierQuote` on the
   * table-data SQL options. */
  identifierQuote?: string;
}

export function buildDropObjectSql(options: DropObjectSqlOptions): Promise<string> {
  return api.buildDropObjectSql(options);
}

export function buildDropTableSql(options: TableAdminSqlOptions): Promise<string> {
  return api.buildDropTableSql(options);
}

export function buildDropTableChildObjectSql(options: DropTableChildObjectSqlOptions): Promise<string> {
  return api.buildDropTableChildObjectSql(options);
}

export function buildEmptyTableSql(options: TableAdminSqlOptions): Promise<string> {
  return api.buildEmptyTableSql(options);
}

export function buildTruncateTableSql(options: TableAdminSqlOptions): Promise<string> {
  return api.buildTruncateTableSql(options);
}

/**
 * TRUNCATE statement for text the frontend assembles itself (data generation).
 * Mirrors the backend builder: Db2 requires IMMEDIATE for row-organized tables
 * (the default) and rejects the bare form with SQLCODE=-104.
 */
export function truncateTableStatement(databaseType: DatabaseType | undefined, qualifiedTable: string): string {
  return `TRUNCATE TABLE ${qualifiedTable}${databaseType === "db2" ? " IMMEDIATE" : ""};`;
}

export function buildVacuumTableSql(options: VacuumTableSqlOptions): Promise<string> {
  return api.buildVacuumTableSql(options);
}

export function buildMysqlAutoIncrementSql(options: MysqlAutoIncrementSqlOptions): Promise<string> {
  return api.buildMysqlAutoIncrementSql(options);
}

const MYSQL_AUTO_INCREMENT_PROFILES = new Set(["mysql", "mariadb", "tidb", "oceanbase", "tdsql", "polardb", "greatsql", "custom_mysql", "dolt", "goldendb"]);

export function supportsMysqlAutoIncrement(connection: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined): boolean {
  if (!connection) return false;
  if (connection.db_type === "goldendb") return true;
  if (connection.db_type !== "mysql") return false;
  const profile = connection.driver_profile?.trim().toLowerCase();
  return !profile || MYSQL_AUTO_INCREMENT_PROFILES.has(profile);
}

export type MysqlTableMaintenanceOperation = "analyze" | "check" | "optimize" | "repair";

export const MYSQL_TABLE_MAINTENANCE_OPERATIONS: readonly MysqlTableMaintenanceOperation[] = ["analyze", "check", "optimize", "repair"];

// ANALYZE/CHECK/OPTIMIZE/REPAIR TABLE are MySQL/MariaDB statements; other MySQL-protocol
// engines (TiDB, Doris, OceanBase, ...) reject some of them, so only the plain family is listed.
const MYSQL_TABLE_MAINTENANCE_PROFILES = new Set(["mysql", "mariadb", "greatsql"]);

export function supportsMysqlTableMaintenance(connection: Pick<ConnectionConfig, "db_type" | "driver_profile"> | undefined): boolean {
  if (connection?.db_type !== "mysql") return false;
  const profile = connection.driver_profile?.trim().toLowerCase();
  return !profile || MYSQL_TABLE_MAINTENANCE_PROFILES.has(profile);
}

export function buildMysqlTableMaintenanceSql(operation: MysqlTableMaintenanceOperation, tableName: string): string {
  return `${operation.toUpperCase()} TABLE \`${tableName.replace(/`/g, "``")}\``;
}

/**
 * Reduce the result set of a MySQL maintenance statement (columns Table, Op, Msg_type,
 * Msg_text) to one line: the error text if any row is an error, otherwise the last message
 * (an InnoDB OPTIMIZE reports a "recreate + analyze" note before its final "OK").
 */
export function summarizeMysqlTableMaintenanceResult(result: Pick<QueryResult, "columns" | "rows"> | undefined): { ok: boolean; message: string } {
  const columns = (result?.columns ?? []).map((column) => column.toLowerCase());
  const typeIndex = columns.indexOf("msg_type");
  const textIndex = columns.indexOf("msg_text");
  const rows = result?.rows ?? [];
  if (typeIndex < 0 || textIndex < 0 || rows.length === 0) return { ok: true, message: "" };
  const errors = rows.filter((row) => String(row[typeIndex]).toLowerCase() === "error").map((row) => String(row[textIndex] ?? ""));
  if (errors.length > 0) return { ok: false, message: errors.join("; ") };
  return { ok: true, message: String(rows[rows.length - 1][textIndex] ?? "") };
}

const DROP_TABLE_CASCADE_DATABASE_TYPES: readonly DatabaseType[] = ["postgres", "redshift", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "opengauss"];
const TRUNCATE_TABLE_CASCADE_DATABASE_TYPES: readonly DatabaseType[] = ["postgres", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "opengauss"];

export function supportsDropTableCascade(databaseType?: DatabaseType): boolean {
  return !!databaseType && DROP_TABLE_CASCADE_DATABASE_TYPES.includes(databaseType);
}

export function supportsTruncateTableCascade(databaseType?: DatabaseType): boolean {
  return !!databaseType && TRUNCATE_TABLE_CASCADE_DATABASE_TYPES.includes(databaseType);
}

export function buildDropDatabaseSql(options: DatabaseNameSqlOptions): Promise<string> {
  return api.buildDropDatabaseSql(options);
}

/**
 * SQL Server refuses `DROP DATABASE` with `Msg 3702` while any other session references the
 * database, so dropping one that still has connections requires an explicit eviction step
 * (`SET SINGLE_USER WITH ROLLBACK IMMEDIATE`). Other engines either drop regardless (MySQL) or
 * have their own force syntax, so the option is offered for SQL Server only.
 */
export function supportsDropDatabaseCloseConnections(databaseType?: DatabaseType): boolean {
  return databaseType === "sqlserver";
}

export function buildCreateSchemaSql(options: SchemaNameSqlOptions): Promise<string> {
  return api.buildCreateSchemaSql(options);
}

export function buildDropSchemaSql(options: SchemaNameSqlOptions): Promise<string> {
  return api.buildDropSchemaSql(options);
}

const POSTGRES_FAMILY_SCHEMA_RENAME_DATABASE_TYPES: ReadonlySet<DatabaseType> = new Set(["postgres", "redshift", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "opengauss", "gbase8c"]);
const POSTGRES_SCHEMA_RENAME_DRIVER_PROFILES = new Set(["postgres", "custom_postgres", "cloudberry", "opentenbase", "cockroachdb"]);
// CockroachDB and KWDB reject `ALTER SCHEMA ... RENAME TO` on built-in schemas
// including `public`, whereas standard PostgreSQL allows renaming `public`.
const COCKROACH_PROTECTED_RENAME_SCHEMAS = new Set(["crdb_internal", "pg_extension", "public"]);

export function supportsPostgresSchemaRename(connection?: JdbcDialectConnection): boolean {
  if (!connection) return false;
  const dbType = effectiveDatabaseTypeForConnection(connection);
  if (!dbType || !POSTGRES_FAMILY_SCHEMA_RENAME_DATABASE_TYPES.has(dbType)) return false;
  if (connection.db_type === "postgres") {
    const profile = connection.driver_profile?.trim().toLowerCase();
    if (!isNativePostgresProfile(connection.db_type, profile) && !POSTGRES_SCHEMA_RENAME_DRIVER_PROFILES.has(profile ?? "")) return false;
  }
  return true;
}

export function isProtectedPostgresSchemaForRename(connection: JdbcDialectConnection | undefined, schemaName: string): boolean {
  const dbType = effectiveDatabaseTypeForConnection(connection);
  if (isSystemSchemaName(dbType, schemaName)) return true;
  const profile = connection?.driver_profile?.trim().toLowerCase();
  if (dbType === "kwdb" || (dbType === "postgres" && profile === "cockroachdb")) {
    return COCKROACH_PROTECTED_RENAME_SCHEMAS.has(schemaName.toLowerCase());
  }
  return false;
}

export function isValidPostgresSchemaRenameName(name: string): boolean {
  return name.length > 0 && !name.startsWith("pg_") && !name.includes("\0") && new TextEncoder().encode(name).length <= 63;
}

export function buildRenamePostgresSchemaSql(oldName: string, newName: string, identifierQuote?: string): string {
  const quote = identifierQuote?.trim() === "`" ? "`" : '"';
  return `ALTER SCHEMA ${quoteSchemaRenameIdentifier(oldName, quote)} RENAME TO ${quoteSchemaRenameIdentifier(newName, quote)};`;
}

function quoteSchemaRenameIdentifier(value: string, quote: "`" | '"'): string {
  return `${quote}${value.replaceAll(quote, quote + quote)}${quote}`;
}

export function damengDropSchemaExecutionSchema(username: string | null | undefined, targetSchema: string): string | null {
  const executionSchema = username?.trim();
  const normalizedTargetSchema = targetSchema.trim().toUpperCase();
  if (!executionSchema || !normalizedTargetSchema || executionSchema.toUpperCase() === normalizedTargetSchema) return null;
  return executionSchema;
}

export function supportsSchemaComment(databaseType?: DatabaseType): boolean {
  return ["postgres", "gaussdb", "kwdb", "kingbase", "highgo", "uxdb", "vastbase", "opengauss", "yashandb"].includes(databaseType || "");
}

export function buildUpdateDatabasePropertiesSql(options: DatabasePropertyEditSqlOptions): Promise<string> {
  return api.buildUpdateDatabasePropertiesSql(options);
}

export function buildGetDatabaseCommentSql(options: DatabaseNameSqlOptions): string {
  if (!supportsSchemaComment(options.databaseType)) {
    throw new Error("Database comments are not supported by this database");
  }
  return ["SELECT pg_catalog.shobj_description(db.oid, 'pg_database') AS comment", "FROM pg_catalog.pg_database db", `WHERE db.datname = ${quoteSqlLiteral(options.name)};`].join("\n");
}

export function buildGetSchemaCommentSql(options: SchemaNameSqlOptions): string {
  if (!supportsSchemaComment(options.databaseType)) {
    throw new Error("Schema comments are not supported by this database");
  }
  return ["SELECT d.description AS comment", "FROM pg_catalog.pg_namespace n", "LEFT JOIN pg_catalog.pg_description d ON d.objoid = n.oid AND d.objsubid = 0 AND d.classoid = 'pg_namespace'::regclass", `WHERE n.nspname = ${quoteSqlLiteral(options.name)};`].join("\n");
}

export function buildSetSchemaCommentSql(options: SchemaCommentSqlOptions): string {
  if (!supportsSchemaComment(options.databaseType)) {
    throw new Error("Schema comments are not supported by this database");
  }
  const comment = options.comment.trim();
  const literal = comment ? quoteSqlLiteral(comment) : "NULL";
  return `COMMENT ON SCHEMA ${quotePostgresIdentifier(options.name)} IS ${literal};`;
}

export function buildDuplicateTableStructureSql(options: DuplicateTableStructureSqlOptions): Promise<string> {
  return api.buildDuplicateTableStructureSql(options);
}

export function kingbaseDuplicateStructureTransaction(plan: DuplicateTableStructurePlan, { databaseType, connectionId, database, schema, catalog }: Pick<DuplicateTableStructurePlanOptions, "databaseType" | "connectionId" | "database" | "schema" | "catalog">) {
  if (databaseType !== "kingbase" || !plan.executeAsScript) return undefined;

  return () => {
    const statements = splitSqlStatementRanges(plan.sql, "kingbase").map(({ sql }) => sql);
    return api.executeInTransaction(connectionId, database, statements, schema ?? undefined, catalog);
  };
}

export function duplicateTableStructureRequiresScript(sql: string): boolean {
  return /;\s*\n\s*COMMENT ON (?:TABLE|COLUMN)\b/i.test(sql);
}

export function buildCopyTableDataSql(options: CopyTableDataSqlOptions): Promise<string> {
  return api.buildCopyTableDataSql(options);
}

function quotePostgresIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function quoteSqlLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildCreateExtensionSql(name: string, schema?: string | null): string {
  const extName = quotePostgresIdentifier(name);
  if (schema) {
    return `CREATE EXTENSION ${extName} WITH SCHEMA ${quotePostgresIdentifier(schema)};`;
  }
  return `CREATE EXTENSION ${extName};`;
}

export function buildDropExtensionSql(name: string, cascade = false): string {
  const extName = quotePostgresIdentifier(name);
  return cascade ? `DROP EXTENSION ${extName} CASCADE;` : `DROP EXTENSION ${extName};`;
}

export function buildListAvailableExtensionsSql(schema?: string | null): string {
  // pg_available_extensions shows extensions available for installation
  if (schema) {
    return `SELECT name, default_version, comment FROM pg_catalog.pg_available_extensions WHERE installed_version IS NULL ORDER BY name`;
  }
  return `SELECT name, default_version, comment FROM pg_catalog.pg_available_extensions WHERE installed_version IS NULL ORDER BY name`;
}
