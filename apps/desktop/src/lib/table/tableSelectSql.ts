import type { DatabaseType } from "@/types/database.ts";
import { isSchemaAware, usesDatabaseObjectTreeMode } from "@/lib/database/databaseCapabilities.ts";
import { DATABASE_SCHEMA_QUALIFIED_TYPES } from "@/lib/database/databaseCapabilitySets";
import { jdbcDriverProfileUsesSchemaQualification } from "@/lib/database/jdbcDialect";
import * as api from "@/lib/backend/api.ts";
import { parseDataGridOrderByInput } from "@/lib/dataGrid/dataGridOrderByParser.ts";
import { parseSqlServerLinkedSchema, sqlServerLinkedTableName } from "@/lib/database/sqlServerLinkedServers.ts";
import { isExplicitlyQuotedSqlIdentifier, quoteGaussDbJdbcIdentifier, requiresClickhouseIdentifierQuote, requiresDamengIdentifierQuote, requiresMysqlIdentifierQuote, requiresOracleIdentifierQuote, requiresPostgresIdentifierQuote, requiresSapHanaIdentifierQuote } from "@/lib/sql/sqlIdentifier.ts";
import { sqlSemanticDialectFor } from "@/lib/sql/semantic/dialect";
import { sqlSemanticTableNameSpans } from "@/lib/sql/semantic/model";
import { tokenIsIdentifier, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";

export interface BuildTableSelectSqlOptions {
  databaseType?: DatabaseType;
  driverProfile?: string;
  /** Server version reported by the connection (for example `Neo4j/4.4.44`). Engines that
   * renamed a built-in function across releases (Neo4j below 5 uses `id()` where 5+ uses
   * `elementId()`) need it to generate SQL the connected server understands. */
  serverVersion?: string;
  identifierQuote?: string;
  schema?: string;
  tableName: string;
  tableType?: string;
  primaryKeys?: string[];
  columns?: string[];
  /** Select exactly `columns` instead of the engine's default projection. For SQL that is read or copied, not for loading table data. */
  projectColumns?: boolean;
  columnTypes?: string[];
  largeValuePreviewSize?: number;
  fallbackOrderColumns?: string[];
  orderBy?: string;
  limit?: number;
  offset?: number;
  useDriverRowOffset?: boolean;
  whereInput?: string;
  /** Table-data view: let engines refuse an unbounded scan when no WHERE is supplied. */
  guardUnboundedScan?: boolean;
  includeRowId?: boolean;
  catalog?: string;
  database?: string;
  /** Include the active database when this dialect supports `database.table` references. */
  includeDatabaseName?: boolean;
  /** Omit optional identifier quotes while retaining quotes required by the dialect. */
  quoteIdentifiers?: boolean;
  /**
   * Identifier-folding dialect the connection's compatibility mode follows when
   * deciding which bare names `quoteIdentifiers: false` may leave unquoted
   * (e.g. Kingbase Oracle mode folds bare identifiers to uppercase, #17260).
   * Defaults to `databaseType` when absent.
   */
  quoteFoldingDatabaseType?: DatabaseType;
}

const DATABASE_QUALIFIED_TABLE_TYPES = new Set<DatabaseType>(["mysql", "clickhouse", "doris", "starrocks", "goldendb"]);

// SQL Server is the one engine whose generated SQL needs both namespaces at
// once: `database.schema.table`. The other engines above address a table with a
// single additional segment (`database.table`).
const DATABASE_SCHEMA_PREFIXED_TABLE_TYPES = new Set<DatabaseType>(["sqlserver"]);

// `includeDatabaseName === false` drops the schema qualifier — the "database
// name" on schema-aware engines — except for databases that can only address
// objects through their full qualified name (`catalog.schema.table` /
// `database.schema.table`), where dropping it would break the query.
export function dropsSchemaQualifier(databaseType: DatabaseType | undefined, includeDatabaseName?: boolean, catalog?: string): boolean {
  if (includeDatabaseName !== false || databaseType === undefined || databaseType === "tdengine" || DATABASE_SCHEMA_QUALIFIED_TYPES.has(databaseType)) return false;
  return !catalog || catalog === "internal" || (databaseType !== "doris" && databaseType !== "starrocks");
}

/**
 * Strip optional schema/database qualifiers from table metadata used to build
 * generated SQL. Mirrors `dropsSchemaQualifier` so copy-as-INSERT/UPDATE
 * extractors honor "Include database name in generated SQL" the same way
 * SELECT templates do (#9326).
 */
export function tableMetaWithoutOptionalDatabaseQualifier<T extends { schema?: string; database?: string; catalog?: string }>(tableMeta: T | undefined, databaseType: DatabaseType | undefined, includeDatabaseName?: boolean): T | undefined {
  if (!tableMeta || !dropsSchemaQualifier(databaseType, includeDatabaseName, tableMeta.catalog)) return tableMeta;
  if (tableMeta.schema === undefined && tableMeta.database === undefined) return tableMeta;
  return { ...tableMeta, schema: undefined, database: undefined };
}

function sqlStatementSpans(sql: string, dialectId: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  let start = 0;
  const appendSpan = (end: number) => {
    let trimmedStart = start;
    let trimmedEnd = end;
    while (trimmedStart < trimmedEnd && /\s/.test(sql[trimmedStart] ?? "")) trimmedStart += 1;
    while (trimmedEnd > trimmedStart && /\s/.test(sql[trimmedEnd - 1] ?? "")) trimmedEnd -= 1;
    if (trimmedStart < trimmedEnd) spans.push({ start: trimmedStart, end: trimmedEnd });
  };

  for (const token of tokenizeSqlSemantic(sql, dialectId)) {
    if (token.kind !== "punctuation" || token.text !== ";" || token.depth !== 0) continue;
    appendSpan(token.span.start);
    start = token.span.end;
  }
  appendSpan(sql.length);
  return spans;
}

export function quoteTableIdentifier(databaseType: DatabaseType | undefined, name: string): string {
  // Mirrors Rust `quote_table_identifier`: re-quoting an already delimited name
  // produced `"""neptune"""` and PostgreSQL rejected it (#14194).
  if ((databaseType === "gaussdb" || databaseType === "opengauss" || databaseType === "postgres") && isExplicitlyQuotedSqlIdentifier(name)) return name;
  if (databaseType === "iotdb") return name;
  // SOQL has no delimited identifiers — `"Account"` is a string literal there and
  // `SELECT * FROM "Account"` fails with MALFORMED_QUERY. Mirrors the Rust
  // `quote_table_identifier` so a grid ORDER BY / filter matches what the backend builds.
  if (databaseType === "salesforce") return name;
  // JDBC connections use the driver-reported identifier quote string
  // (DatabaseMetaData.getIdentifierQuoteString()) — pass through unquoted.
  if (databaseType === "jdbc") return name;
  if (databaseType === "bigquery") return `\`${name.replace(/`/g, "\\`")}\``;
  // Cloud Spanner defaults to the GoogleSQL dialect (backticks). PostgreSQL-dialect
  // databases report `"` on connect and take the quoteTableDataIdentifier path.
  if (databaseType === "spanner") return `\`${name.replace(/`/g, "\\`")}\``;
  if (
    databaseType === "mysql" ||
    databaseType === "clickhouse" ||
    databaseType === "hive" ||
    databaseType === "argo" ||
    databaseType === "transwarp" ||
    databaseType === "kyuubi" ||
    databaseType === "impala" ||
    databaseType === "spark" ||
    databaseType === "databricks" ||
    databaseType === "databend" ||
    databaseType === "tdengine" ||
    databaseType === "access" ||
    databaseType === "doris" ||
    databaseType === "starrocks" ||
    databaseType === "goldendb"
  )
    return `\`${name.replace(/`/g, "``")}\``;
  if ((databaseType === "informix" || databaseType === "gbase8s") && /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) return name;
  if (databaseType === "neo4j") return quoteCypherIdentifier(name);
  if (databaseType === "sqlserver") return `[${name.replace(/\]/g, "]]")}]`;
  return `"${name.replace(/"/g, '""')}"`;
}

export function quoteTableDataIdentifier(databaseType: DatabaseType | undefined, name: string, identifierQuote?: string): string {
  if (databaseType === "jdbc" && identifierQuote != null) {
    if (!identifierQuote) return name;
    return `${identifierQuote}${name.replaceAll(identifierQuote, identifierQuote + identifierQuote)}${identifierQuote}`;
  }
  if ((databaseType === "gaussdb" || databaseType === "opengauss" || databaseType === "postgres") && identifierQuote != null) return quoteGaussDbJdbcIdentifier(name, identifierQuote);
  if ((databaseType === "kingbase" || databaseType === "informix" || databaseType === "gbase8s" || databaseType === "spanner") && identifierQuote != null) {
    if (!identifierQuote) return name;
    return `${identifierQuote}${name.replaceAll(identifierQuote, identifierQuote + identifierQuote)}${identifierQuote}`;
  }
  return quoteTableIdentifier(databaseType, name);
}

function quoteWithDelimiter(name: string, delimiter: string): string {
  if (delimiter === "[") return `[${name.replace(/\]/g, "]]")}]`;
  return `${delimiter}${name.replaceAll(delimiter, delimiter + delimiter)}${delimiter}`;
}

function requiresIdentifierQuote(databaseType: DatabaseType | undefined, name: string, identifierQuote?: string): boolean {
  if (isExplicitlyQuotedSqlIdentifier(name)) return false;
  switch (databaseType) {
    case "clickhouse":
      return requiresClickhouseIdentifierQuote(name);
    case "mysql":
    case "hive":
    case "argo":
    case "transwarp":
    case "kyuubi":
    case "impala":
    case "spark":
    case "databricks":
    case "databend":
    case "tdengine":
    case "access":
    case "doris":
    case "starrocks":
    case "goldendb":
      return requiresMysqlIdentifierQuote(name);
    case "oracle":
    case "oceanbase-oracle":
      return requiresOracleIdentifierQuote(name);
    case "dameng":
      return requiresDamengIdentifierQuote(name);
    case "saphana":
      return requiresSapHanaIdentifierQuote(name);
    case "postgres":
    case "gaussdb":
    case "opengauss":
    case "kingbase":
      return identifierQuote === "`" ? requiresMysqlIdentifierQuote(name) : requiresPostgresIdentifierQuote(name);
    case "sqlserver":
      return requiresMysqlIdentifierQuote(name);
    case "jdbc":
      return identifierQuote === "`" ? requiresMysqlIdentifierQuote(name) : requiresPostgresIdentifierQuote(name);
    default:
      return requiresMysqlIdentifierQuote(name);
  }
}

/**
 * Omits optional identifier quotes while preserving quotes needed for reserved,
 * mixed-case, or otherwise non-bare identifiers.
 */
export function quoteTableIdentifierIfNeeded(databaseType: DatabaseType | undefined, name: string, identifierQuote?: string): string {
  if (isExplicitlyQuotedSqlIdentifier(name) || !requiresIdentifierQuote(databaseType, name, identifierQuote)) return name;
  if (databaseType === "jdbc" && identifierQuote) return quoteWithDelimiter(name, identifierQuote);
  if ((databaseType === "postgres" || databaseType === "gaussdb" || databaseType === "opengauss" || databaseType === "kingbase") && identifierQuote) {
    return quoteGaussDbJdbcIdentifier(name, identifierQuote);
  }
  return quoteTableIdentifier(databaseType, name);
}

function quoteCypherIdentifier(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}

export function tdengineTablePrefix({ database, schema, quoteIdentifiers }: Pick<BuildTableSelectSqlOptions, "database" | "schema" | "quoteIdentifiers">): string {
  const namespace = database?.trim() || schema?.trim();
  if (!namespace) return "";
  const quoted = quoteIdentifiers === false ? quoteTableIdentifierIfNeeded("tdengine", namespace) : quoteTableIdentifier("tdengine", namespace);
  return `${quoted}.`;
}

export function qualifiedTableName(
  options: Pick<BuildTableSelectSqlOptions, "databaseType" | "driverProfile" | "identifierQuote" | "schema" | "tableName" | "catalog" | "database" | "includeDatabaseName" | "quoteIdentifiers" | "quoteFoldingDatabaseType"> & { defaultSchema?: string; includeInternalCatalog?: boolean },
): string {
  const { databaseType, driverProfile, identifierQuote, schema, tableName, catalog, database, includeDatabaseName, quoteIdentifiers, defaultSchema, quoteFoldingDatabaseType } = options;
  const unquotedType = quoteFoldingDatabaseType ?? databaseType;
  const quoteTable = (name: string) => (quoteIdentifiers === false ? quoteTableIdentifierIfNeeded(unquotedType, name, identifierQuote) : quoteTableIdentifier(databaseType, name));
  const quoteTableData = (name: string) => (quoteIdentifiers === false ? quoteTableIdentifierIfNeeded(unquotedType, name, identifierQuote) : quoteTableDataIdentifier(databaseType, name, identifierQuote));
  if (databaseType === "gbase8s" || (databaseType === "informix" && driverProfile?.trim().toLowerCase() === "gbase8s")) {
    return quoteTableData(tableName);
  }
  if (databaseType === "tdengine" || (databaseType === "jdbc" && driverProfile?.trim().toLowerCase() === "tdengine")) {
    const prefix = tdengineTablePrefix(options);
    if (prefix) return prefix + (quoteIdentifiers === false ? quoteTableIdentifierIfNeeded("tdengine", tableName) : quoteTableIdentifier("tdengine", tableName));
  }
  // Doris / StarRocks multi-catalog: address external-catalog tables with the
  // 3-part `catalog.database.table` form, which the engines accept directly.
  if (catalog && (catalog !== "internal" || options.includeInternalCatalog) && (databaseType === "doris" || databaseType === "starrocks")) {
    const quotedCatalog = quoteTable(catalog);
    const quotedTable = quoteTable(tableName);
    // Doris/StarRocks have no separate schema concept; the database under the
    // external catalog is the middle segment. Prefer schema when a caller
    // passes it that way, otherwise fall back to database.
    const middle = schema?.trim() || database?.trim();
    if (middle) {
      return `${quotedCatalog}.${quoteTable(middle)}.${quotedTable}`;
    }
    return `${quotedCatalog}.${quotedTable}`;
  }
  if (databaseType === "iotdb") {
    const trimmedSchema = schema?.trim();
    if (trimmedSchema && tableName !== trimmedSchema && !tableName.startsWith(`${trimmedSchema}.`)) {
      return `${quoteTable(trimmedSchema)}.${quoteTable(tableName)}`;
    }
    return quoteTable(tableName);
  }
  if ((databaseType === "gaussdb" || databaseType === "opengauss" || databaseType === "postgres" || databaseType === "kingbase") && identifierQuote != null) {
    // On the PostgreSQL family the schema — not the database, which these
    // engines cannot cross on one connection — is the addressing dimension.
    // It stays omitted by default (#9110), but a table outside the
    // connection's default schema is always qualified (#13235): a bare name
    // would silently resolve through search_path into the default schema's
    // table. Callers without a known defaultSchema keep the legacy behavior.
    const quotedTable = quoteTableData(tableName);
    if (dropsSchemaQualifier(databaseType, includeDatabaseName)) {
      const trimmedSchema = schema?.trim();
      const trimmedDefault = defaultSchema?.trim();
      if (trimmedSchema && trimmedDefault && trimmedSchema !== trimmedDefault) {
        return `${quoteTableData(trimmedSchema)}.${quotedTable}`;
      }
      return quotedTable;
    }
    const trimmedSchema = schema?.trim();
    if (trimmedSchema) {
      return `${quoteTableData(trimmedSchema)}.${quotedTable}`;
    }
    return quotedTable;
  }
  if (databaseType === "jdbc" && jdbcDriverProfileUsesSchemaQualification(driverProfile)) {
    const quotedTable = quoteTableData(tableName);
    if (dropsSchemaQualifier(databaseType, includeDatabaseName)) return quotedTable;
    const trimmedSchema = schema?.trim();
    return trimmedSchema ? `${quoteTableData(trimmedSchema)}.${quotedTable}` : quotedTable;
  }
  // Cloud Spanner mirrors `uses_connection_identifier_quote` on the backend, which
  // counts Spanner unconditionally: the branch must not be gated on a reported
  // quote, otherwise a connection whose quote has not loaded yet would fall through
  // to the SCHEMA_AWARE_TYPES path and silently drop the schema qualifier. A blank
  // schema (GoogleSQL's default) drops the dot separator with it, because
  // `` `s`.`t` `` with an empty `s` is a Spanner syntax error; a missing quote falls
  // back to the GoogleSQL backtick default, exactly like `identifiers.rs`.
  if (databaseType === "spanner") {
    const quotedTable = quoteTableData(tableName);
    // `database` holds the resource path `projects/{p}/instances/{i}/databases/{d}`, and callers
    // that treat the database as the schema (the sidebar SQL templates collapse
    // `node.schema || node.database`) would otherwise emit `` `projects/…`.`singers` ``. A Spanner
    // schema name is letters, digits and underscores, so the path separator identifies it.
    const trimmedSchema = schema?.trim();
    const schemaQualifier = trimmedSchema && !trimmedSchema.includes("/") ? trimmedSchema : undefined;
    return schemaQualifier ? `${quoteTableData(schemaQualifier)}.${quotedTable}` : quotedTable;
  }
  if (databaseType === "informix" && identifierQuote != null) {
    const quotedTable = quoteTableData(tableName);
    if (dropsSchemaQualifier(databaseType, includeDatabaseName)) return quotedTable;
    const trimmedSchema = schema?.trim();
    return trimmedSchema ? `${quoteTableData(trimmedSchema)}.${quotedTable}` : quotedTable;
  }
  if ((isSchemaAware(databaseType) || databaseType === "sqlite") && !usesDatabaseObjectTreeMode(databaseType) && schema) {
    if (databaseType === "sqlserver") {
      const linked = parseSqlServerLinkedSchema(schema);
      if (linked) {
        return quoteIdentifiers === false ? [linked.server, linked.catalog, linked.schema, tableName].map((name) => quoteTableIdentifierIfNeeded(unquotedType, name)).join(".") : sqlServerLinkedTableName(linked, tableName);
      }
      // issue #9262: SQL Server can address every table on the connection as
      // `database.schema.table`, and the setting opts that three-part form in.
      // A linked-server schema already carries `server|catalog|schema`, so it
      // must never gain the local database on top.
      const trimmedDatabase = includeDatabaseName ? database?.trim() : undefined;
      if (trimmedDatabase) {
        return `${quoteTable(trimmedDatabase)}.${quoteTable(schema)}.${quoteTable(tableName)}`;
      }
    }
    // The schema qualifier is the "database name" on schema-aware engines
    // (Oracle's SYSTEM, PG's public, ...). `dropsSchemaQualifier` keeps it
    // for databases whose queries would not resolve without it.
    if (dropsSchemaQualifier(databaseType, includeDatabaseName)) {
      return quoteTable(tableName);
    }
    return `${quoteTable(schema)}.${quoteTable(tableName)}`;
  }
  // MySQL-style engines use the selected database as their table namespace.
  // Keep this opt-in so existing generated SQL remains unchanged by default.
  const trimmedDatabase = database?.trim();
  if (includeDatabaseName && trimmedDatabase && databaseType && DATABASE_QUALIFIED_TABLE_TYPES.has(databaseType)) {
    return `${quoteTable(trimmedDatabase)}.${quoteTable(tableName)}`;
  }
  return quoteTable(tableName);
}

/** A standalone statement can replay in another database only if the name carries the database. */
export function databaseQualifiedTableName(options: Parameters<typeof qualifiedTableName>[0]): string | undefined {
  const { databaseType, database, schema } = options;
  if (!databaseType || !database?.trim() || database !== database.trim()) return undefined;
  if (!DATABASE_QUALIFIED_TABLE_TYPES.has(databaseType) && !(DATABASE_SCHEMA_PREFIXED_TABLE_TYPES.has(databaseType) && schema?.trim())) return undefined;
  // Without an external catalog, DBX resolves Doris-family metadata in the built-in catalog.
  // Include it explicitly so a script replayed from an external catalog still reaches that table.
  const defaultCatalog = databaseType === "doris" ? "internal" : databaseType === "starrocks" ? "default_catalog" : undefined;
  const catalog = options.catalog ?? defaultCatalog;
  return qualifiedTableName({ ...options, catalog, schema: defaultCatalog ? undefined : schema, includeDatabaseName: true, includeInternalCatalog: true });
}

interface SqlCteVisibility {
  name: string;
  visibleFrom: number;
  visibleUntil: number;
}

function matchingSqlParenthesisToken(tokens: readonly SqlSemanticToken[], openIndex: number): number {
  const open = tokens[openIndex];
  if (open?.text !== "(") return -1;
  for (let index = openIndex + 1; index < tokens.length; index += 1) {
    if (tokens[index]?.text === ")" && tokens[index]?.depth === open.depth) return index;
  }
  return -1;
}

function sqlCteVisibilities(tokens: readonly SqlSemanticToken[], sqlLength: number): SqlCteVisibility[] {
  const visibilities: SqlCteVisibility[] = [];
  for (let withIndex = 0; withIndex < tokens.length; withIndex += 1) {
    const withToken = tokens[withIndex];
    if (withToken?.kind !== "word" || withToken.normalized !== "with") continue;
    const depth = withToken.depth;
    const scopeEnd = tokens.find((token, index) => index > withIndex && token.depth < depth)?.span.start ?? sqlLength;
    let index = withIndex + 1;
    if (tokens[index]?.depth === depth && tokens[index]?.normalized === "recursive") index += 1;

    while (index < tokens.length) {
      while (tokens[index]?.depth === depth && tokens[index]?.text === ",") index += 1;
      const nameToken = tokens[index];
      if (!nameToken || nameToken.depth !== depth || !tokenIsIdentifier(nameToken)) break;
      index += 1;

      if (tokens[index]?.depth === depth && tokens[index]?.text === "(") {
        const columnsClose = matchingSqlParenthesisToken(tokens, index);
        if (columnsClose < 0) break;
        index = columnsClose + 1;
      }
      if (tokens[index]?.depth === depth && tokens[index]?.normalized === "as") index += 1;
      if (tokens[index]?.depth !== depth || tokens[index]?.text !== "(") break;
      const bodyOpen = index;
      const bodyClose = matchingSqlParenthesisToken(tokens, bodyOpen);
      if (bodyClose < 0) break;
      visibilities.push({
        name: unquoteSqlSemanticIdentifier(nameToken),
        visibleFrom: tokens[bodyOpen]!.span.end,
        visibleUntil: scopeEnd,
      });
      index = bodyClose + 1;
      if (tokens[index]?.depth !== depth || tokens[index]?.text !== ",") break;
    }
  }
  return visibilities;
}

/**
 * Counts the qualifier segments a table name already carries and reports where a
 * database prefix has to be inserted. `sqlSemanticTableNameSpans` only exposes
 * the final segment, so the qualifier chain is rebuilt from the surrounding
 * tokens (`[dbo].[t]` -> one segment starting at `[dbo]`).
 */
function sqlTableNameQualifier(tokens: readonly SqlSemanticToken[], index: number): { parts: number; start: number } {
  let parts = 0;
  let cursor = index;
  let start = tokens[index]?.span.start ?? 0;
  while (cursor >= 2 && tokens[cursor - 1]?.text === "." && tokenIsIdentifier(tokens[cursor - 2])) {
    cursor -= 2;
    parts += 1;
    start = tokens[cursor]?.span.start ?? start;
  }
  return { parts, start };
}

/**
 * Qualifies physical table sources shown in a result footer without changing
 * the SQL that was actually executed. The semantic model deliberately skips
 * CTE names, strings, and comments that can happen to contain FROM/JOIN text.
 *
 * MySQL-family engines have the active database inserted in front of a one-part
 * table name. SQL Server instead keeps the schema it already names and gains the
 * database in front of it (`[dbo].[t]` -> `[db].[dbo].[t]`), because
 * `db.table` is not a valid SQL Server reference. Names that omit the schema or
 * already carry a database stay untouched.
 */
export function qualifyTableReferencesInSql(sql: string, options: Pick<BuildTableSelectSqlOptions, "databaseType" | "database" | "includeDatabaseName">): string {
  const databaseType = options.databaseType;
  if (!options.includeDatabaseName || !databaseType || !options.database?.trim()) return sql;
  const schemaPrefixed = DATABASE_SCHEMA_PREFIXED_TABLE_TYPES.has(databaseType);
  if (!schemaPrefixed && !DATABASE_QUALIFIED_TABLE_TYPES.has(databaseType)) return sql;
  const database = quoteTableIdentifier(databaseType, options.database.trim());
  // Build replacements from right to left so that every semantic span still
  // points at the original source text. CTEs and already-qualified tables never
  // gain a prefix.
  const semanticOptions = {
    databaseType,
    dialect: databaseType === "goldendb" ? "mysql" : undefined,
  } as const;
  const dialectId = sqlSemanticDialectFor(semanticOptions).id;
  const replacements = sqlStatementSpans(sql, dialectId)
    .flatMap(({ start, end }) => {
      const statementSql = sql.slice(start, end);
      const tokens = tokenizeSqlSemantic(statementSql, dialectId);
      const cteVisibilities = sqlCteVisibilities(tokens, statementSql.length);
      const isCteReference = (name: string, span: { start: number; end: number }): boolean => cteVisibilities.some((cte) => cte.name.toLowerCase() === name.toLowerCase() && span.start >= cte.visibleFrom && span.end <= cte.visibleUntil);
      const tokenIndexBySpan = new Map(tokens.map((token, index) => [`${token.span.start}:${token.span.end}`, index]));

      return sqlSemanticTableNameSpans(statementSql, semanticOptions)
        .map((span) => ({ span, index: tokenIndexBySpan.get(`${span.start}:${span.end}`) }))
        .filter(({ span, index }) => {
          if (index === undefined || isCteReference(unquoteSqlSemanticIdentifier(tokens[index]!), span)) return false;
          return schemaPrefixed ? sqlTableNameQualifier(tokens, index).parts === 1 : sqlTableNameQualifier(tokens, index).parts === 0;
        })
        .map(({ span, index }) => {
          const tableName = unquoteSqlSemanticIdentifier(tokens[index!]!);
          if (schemaPrefixed) {
            const qualifier = sqlTableNameQualifier(tokens, index!);
            return { start: start + qualifier.start, end: start + qualifier.start, replacement: `${database}.` };
          }
          return { start: start + span.start, end: start + span.end, replacement: `${database}.${quoteTableIdentifier(databaseType, tableName)}` };
        });
    })
    .filter(({ start }, index, all) => all.findIndex((candidate) => candidate.start === start) === index)
    .sort((left, right) => right.start - left.start);

  return replacements.reduce((qualifiedSql, { start, end, replacement }) => `${qualifiedSql.slice(0, start)}${replacement}${qualifiedSql.slice(end)}`, sql);
}

export function metricSelector(metricName: string): string {
  const escaped = metricName.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n");
  return `{__name__="${escaped}"}`;
}

export function metricRangeQuery(metricName: string, lookback = "1h"): string {
  return `${metricSelector(metricName)}[${lookback}]`;
}

export function normalizeWhereInput(whereInput?: string): string {
  const withoutSemicolon = whereInput?.trim().replace(/;+$/, "").trim() ?? "";
  return withoutSemicolon.replace(/^where\b/i, "").trim();
}

/**
 * Database types whose data-preview SQL cannot be built without a column list,
 * so the columns must be awaited before the statement is generated rather than
 * refreshed in the background.
 *
 * * MySQL / PostgreSQL / Oracle: the large-value preview projection is derived
 *   from the column types and primary keys.
 * * Salesforce: SOQL has no `SELECT *`. With no known fields the backend builder
 *   falls back to the `FIELDS(ALL)` selector, which the org only accepts with
 *   `LIMIT 200` or less — awaiting the describe keeps every page size working.
 * * Neo4j/NebulaGraph: without node/tag/edge properties, the grid can only show a single
 *   vertex/edge value instead of separate property columns.
 */
export function requiresEagerTableMetadataForDataOpen(databaseType: DatabaseType | undefined): boolean {
  return databaseType === "mysql" || databaseType === "postgres" || databaseType === "oracle" || databaseType === "salesforce" || databaseType === "neo4j" || databaseType === "nebula";
}

export function buildDamengPartitionSelectSql(options: { schema?: string; database?: string; tableName: string; partitionName: string; isSubpartition?: boolean; quoteIdentifiers?: boolean }): string {
  const quote = (name: string) => (options.quoteIdentifiers === false ? quoteTableIdentifierIfNeeded("dameng", name) : quoteTableIdentifier("dameng", name));
  const effectiveSchema = options.schema?.trim() ? options.schema : options.database?.trim() ? options.database : undefined;
  const tableRef = effectiveSchema ? `${quote(effectiveSchema)}.${quote(options.tableName)}` : quote(options.tableName);
  const clause = options.isSubpartition ? "SUBPARTITION" : "PARTITION";
  return `SELECT * FROM ${tableRef} ${clause} (${quote(options.partitionName)});`;
}

// A hand-picked row identifier can name a column PostgreSQL has no ordering for.
const POSTGRES_UNORDERED_TYPE = /^(?:json|xml|point|line|lseg|box|path|polygon|circle)\b/i;

/**
 * A sort on a column with repeated values leaves tied rows in no fixed order, so
 * LIMIT/OFFSET pages can repeat some rows and skip others. Appending the missing
 * primary-key columns makes the order total.
 */
export function withPrimaryKeyTieBreaker(options: BuildTableSelectSqlOptions): BuildTableSelectSqlOptions {
  const { databaseType, orderBy, primaryKeys, columns, columnTypes } = options;
  if (!orderBy?.trim() || !primaryKeys?.length || !columns?.length) return options;
  if (databaseType !== "postgres" && databaseType !== "mysql" && databaseType !== "duckdb") return options;
  // Expressions, NULLS LAST and the like stay exactly as the user wrote them.
  const rules = parseDataGridOrderByInput(orderBy, columns, databaseType);
  const last = rules?.[rules.length - 1];
  if (!rules || !last) return options;
  const missing = primaryKeys.filter((key) => !rules.some((rule) => rule.columnName === key));
  if (!missing.length) return options;
  if (databaseType === "postgres" && missing.some((key) => POSTGRES_UNORDERED_TYPE.test(columnTypes?.[columns.indexOf(key)] ?? ""))) return options;
  // Follow the last direction so an index ending in the primary key still serves the sort.
  const direction = last.direction.toUpperCase();
  const tieBreaker = missing.map((key) => `${quoteTableDataIdentifier(databaseType, key, options.identifierQuote)} ${direction}`).join(", ");
  return { ...options, orderBy: `${orderBy}, ${tieBreaker}` };
}

export async function buildTableSelectSql(options: BuildTableSelectSqlOptions): Promise<string> {
  if (options.databaseType === "victoriametrics") return metricRangeQuery(options.tableName);
  return api.buildTableSelectSql(withPrimaryKeyTieBreaker(options));
}
