import { isInternalDorisCatalog, normalizeDorisExternalCatalogName } from "@/lib/database/databaseFeatureSupport";
import type { SqlCompletionContext, SqlCompletionItem } from "@/lib/sql/sqlCompletion";
import { currentExecutableStatementRange, executableStatementRanges } from "@/lib/sql/sqlStatementRanges";
import type { CatalogInfo, DatabaseType } from "@/types/database";

export interface SqlCompletionTableLookupTarget {
  database: string;
  schema?: string;
  filter: string;
  qualifierDatabase?: string;
  catalog?: string;
  /** True when `catalog` came from an explicit SQL catalog qualifier (even if normalized to undefined for an internal catalog). */
  hasExplicitCatalog?: boolean;
}

export interface SqlCompletionCatalogDatabaseLookupTarget {
  catalog: string;
  externalCatalog?: string;
  alsoMatchesCurrentCatalogDatabase: boolean;
}

export interface SqlCompletionRoutineLookupTarget {
  database: string;
  schema?: string;
  mask: string;
}

export interface SqlCompletionScope {
  database: string;
  schema?: string;
  completionContext: SqlCompletionContext;
}

export interface SqlServerUseDatabaseCompletion {
  from: number;
  prefix: string;
  quoteStyle: "none" | "bracket" | "double";
}

function sqlStatementWithoutLeadingComments(statement: string): string {
  let remaining = statement.trimStart();
  while (remaining) {
    if (remaining.startsWith("--")) {
      const newline = remaining.indexOf("\n");
      remaining = newline < 0 ? "" : remaining.slice(newline + 1).trimStart();
      continue;
    }
    if (remaining.startsWith("/*")) {
      const end = remaining.indexOf("*/", 2);
      if (end < 0) return "";
      remaining = remaining.slice(end + 2).trimStart();
      continue;
    }
    break;
  }
  return remaining;
}

export function sqlServerUseDatabaseFromStatement(statement: string): string | undefined {
  const match = /^USE\s+(?:\[((?:[^\]]|\]\])*)\]|"((?:[^"]|"")*)"|([\p{L}_@#][\p{L}\p{N}_@$#]*))\s*;?\s*$/iu.exec(sqlStatementWithoutLeadingComments(statement));
  if (!match) return undefined;
  if (match[1] !== undefined) return match[1].replaceAll("]]", "]");
  if (match[2] !== undefined) return match[2].replaceAll('""', '"');
  return match[3];
}

/**
 * 方言里 `USE <db>` 会把会话切到另一个库，DBX 的标签库名应当跟着走（#9941）。
 *
 * 只列出已经确认过这一语义的方言：MySQL 及其 wire-protocol 家族，以及
 * ClickHouse——它的 HTTP 接口无会话，服务端 `USE` 不影响后续请求，但每个请求
 * 都带 `database=` 参数，所以「USE 成功后切换标签库」正是让后续查询落到
 * 目标库的唯一途径（#14798）。SQL Server 由
 * `sqlServerUseDatabaseFromStatement` 单独处理（它还接受 `[db]` 括号标识符）。
 */
const USE_DATABASE_SWITCH_DIALECTS: ReadonlySet<DatabaseType> = new Set<DatabaseType>(["mysql", "doris", "starrocks", "goldendb", "gbase", "clickhouse"]);

export function switchesDatabaseWithUseStatement(databaseType: DatabaseType | null | undefined): boolean {
  return !!databaseType && USE_DATABASE_SWITCH_DIALECTS.has(databaseType);
}

/**
 * 解析单条语句里「成功切换当前库」的 `USE <db>`，返回目标库名（反引号、双引号或裸
 * 标识符）。不是 USE 语句、或该方言的 USE 不改库时返回 undefined。
 */
export function useDatabaseFromStatement(statement: string, databaseType?: DatabaseType): string | undefined {
  if (databaseType === "sqlserver") return sqlServerUseDatabaseFromStatement(statement);
  if (!switchesDatabaseWithUseStatement(databaseType)) return undefined;
  const match = /^USE\s+(?:`((?:[^`]|``)*)`|"((?:[^"]|"")*)"|([\p{L}_$][\p{L}\p{N}_$]*))\s*;?\s*$/iu.exec(sqlStatementWithoutLeadingComments(statement));
  if (!match) return undefined;
  if (match[1] !== undefined) return match[1].replaceAll("``", "`");
  if (match[2] !== undefined) return match[2].replaceAll('""', '"');
  return match[3];
}

export function sqlServerUseDatabaseBeforeCursor(sql: string, cursor: number): string | undefined {
  const position = Math.max(0, Math.min(cursor, sql.length));
  let database: string | undefined;
  for (const statement of executableStatementRanges(sql, "sqlserver")) {
    if (statement.from >= position || statement.to >= position) break;
    database = sqlServerUseDatabaseFromStatement(statement.sql) ?? database;
  }
  return database;
}

export interface SqlServerLeadingUseScript {
  querySql: string;
  queryFrom: number;
  queryTo: number;
  database: string;
}

export function sqlServerLeadingUseScript(sql: string): SqlServerLeadingUseScript | undefined {
  const statements = executableStatementRanges(sql, "sqlserver");
  if (statements.length < 2) return undefined;
  const query = statements[statements.length - 1]!;
  let database: string | undefined;
  for (const statement of statements.slice(0, -1)) {
    database = sqlServerUseDatabaseFromStatement(statement.sql);
    if (!database) return undefined;
  }
  return {
    querySql: query.sql,
    queryFrom: query.from,
    queryTo: query.to,
    database: database!,
  };
}

export function replaceSqlServerLeadingUseQuery(sql: string, script: SqlServerLeadingUseScript, querySql: string): string {
  const suffix = sql.slice(script.queryTo);
  const replacement = /^\s*;/u.test(suffix) ? querySql.replace(/;\s*$/u, "") : querySql;
  return `${sql.slice(0, script.queryFrom)}${replacement}${suffix}`;
}

function unclosedQuotedIdentifierPrefix(value: string, quoteStyle: "bracket" | "double"): string | undefined {
  const closingQuote = quoteStyle === "bracket" ? "]" : '"';
  let prefix = "";
  for (let index = 1; index < value.length; index += 1) {
    const character = value[index]!;
    if (character !== closingQuote) {
      prefix += character;
      continue;
    }
    if (value[index + 1] !== closingQuote) return undefined;
    prefix += closingQuote;
    index += 1;
  }
  return prefix;
}

export function resolveSqlServerUseDatabaseCompletion(options: { sql: string; cursor: number; databaseType?: DatabaseType }): SqlServerUseDatabaseCompletion | undefined {
  if (options.databaseType !== "sqlserver") return undefined;
  const position = Math.max(0, Math.min(options.cursor, options.sql.length));
  const statement = currentExecutableStatementRange(options.sql, position, "sqlserver");
  if (!statement || (statement.to > position && options.sql.slice(position, statement.to).trim())) return undefined;

  const beforeCursor = options.sql.slice(statement.from, position);
  const useMatch = /^USE(?=\s)/iu.exec(beforeCursor);
  if (!useMatch) return undefined;

  let targetOffset = useMatch[0].length;
  while (targetOffset < beforeCursor.length && /\s/u.test(beforeCursor[targetOffset]!)) targetOffset += 1;

  const target = beforeCursor.slice(targetOffset);
  if (!target) {
    return {
      from: statement.from + targetOffset,
      prefix: "",
      quoteStyle: "none",
    };
  }
  if (/^[\p{L}_@#][\p{L}\p{N}_@$#]*$/u.test(target)) {
    return {
      from: statement.from + targetOffset,
      prefix: target,
      quoteStyle: "none",
    };
  }

  const quoteStyle = target[0] === "[" ? "bracket" : target[0] === '"' ? "double" : undefined;
  if (!quoteStyle) return undefined;
  const prefix = unclosedQuotedIdentifierPrefix(target, quoteStyle);
  if (prefix === undefined) return undefined;
  return {
    from: statement.from + targetOffset + 1,
    prefix,
    quoteStyle,
  };
}

export function buildSqlServerUseDatabaseCompletionItems(databaseNames: readonly string[], completion: SqlServerUseDatabaseCompletion): SqlCompletionItem[] {
  return databaseNames.map((database) => {
    const escapedDatabase = completion.quoteStyle === "double" ? database.replaceAll('"', '""') : database.replaceAll("]", "]]");
    const apply = completion.quoteStyle === "bracket" ? `${escapedDatabase}]` : completion.quoteStyle === "double" ? `${escapedDatabase}"` : `[${escapedDatabase}]`;
    return {
      label: database,
      filterText: completion.quoteStyle === "none" ? database : escapedDatabase,
      type: "schema",
      detail: "database",
      apply,
      boost: 1_500,
    };
  });
}

export function sqlServerUseCompletionDatabaseNames(options: { databaseNames: readonly string[]; currentDatabase: string; supportsSessionDatabaseSwitch: boolean }): string[] {
  if (options.supportsSessionDatabaseSwitch) return [...options.databaseNames];
  const currentDatabase = options.currentDatabase.trim();
  return currentDatabase ? [findExactName(options.databaseNames, currentDatabase) ?? currentDatabase] : [];
}

export function resolveSqlCompletionScope(options: {
  sql: string;
  cursor: number;
  databaseType?: DatabaseType;
  currentDatabase: string;
  currentSchema?: string;
  knownDatabases?: readonly string[];
  supportsSessionDatabaseSwitch?: boolean;
  useDatabaseDefaultSchema?: string;
  completionContext: SqlCompletionContext;
}): SqlCompletionScope {
  if (options.databaseType !== "sqlserver") {
    return {
      database: options.currentDatabase,
      schema: options.currentSchema,
      completionContext: options.completionContext,
    };
  }
  const parsedDatabase = sqlServerUseDatabaseBeforeCursor(options.sql, options.cursor);
  const database = parsedDatabase ? findExactName(options.knownDatabases, parsedDatabase) : undefined;
  const targetsCurrentDatabase = database?.toLowerCase() === options.currentDatabase.toLowerCase();
  const schema = options.useDatabaseDefaultSchema?.trim();
  if (!database || !schema || (!targetsCurrentDatabase && options.supportsSessionDatabaseSwitch !== true)) {
    return {
      database: options.currentDatabase,
      schema: options.currentSchema,
      completionContext: options.completionContext,
    };
  }
  return {
    database,
    schema,
    completionContext: {
      ...options.completionContext,
      insertDatabase: options.completionContext.insertTable && !options.completionContext.insertDatabase ? database : options.completionContext.insertDatabase,
      insertSchema: options.completionContext.insertTable && !options.completionContext.insertSchema ? schema : options.completionContext.insertSchema,
      referencedTables: options.completionContext.referencedTables.map((table) =>
        table.database
          ? table
          : {
              ...table,
              database,
              schema: table.schema ?? schema,
            },
      ),
    },
  };
}

function findExactName(names: readonly string[] | undefined, value: string): string | undefined {
  return names?.find((name) => name.toLowerCase() === value.toLowerCase());
}

function findCaseSensitiveName(names: readonly string[] | undefined, value: string): string | undefined {
  return names?.find((name) => name === value);
}

export function mergeSqlCompletionQualifierNames(primary: readonly string[], secondary: readonly string[]): string[] {
  return [...new Set([...primary, ...secondary])];
}

export function resolveSqlCompletionSchemaLookupDatabase(options: {
  supportsDatabaseSchemaQualifier?: boolean;
  completionContext: Pick<SqlCompletionContext, "qualifier" | "qualifierParts" | "suggestTables" | "insertTable">;
  knownDatabases?: readonly string[];
  knownSchemas?: readonly string[];
}): string | undefined {
  const { completionContext } = options;
  if (!options.supportsDatabaseSchemaQualifier || !completionContext.suggestTables || completionContext.insertTable) return undefined;
  const qualifier = completionContext.qualifier?.trim();
  const qualifierParts = completionContext.qualifierParts?.filter(Boolean) ?? qualifier?.split(".").filter(Boolean) ?? [];
  if (qualifierParts.length !== 1) return undefined;
  if (findCaseSensitiveName(options.knownSchemas, qualifierParts[0]!)) return undefined;
  return findCaseSensitiveName(options.knownDatabases, qualifierParts[0]!);
}

export function resolveSqlCompletionCatalogDatabaseLookupTarget(options: {
  supportsCatalogDatabaseQualifier?: boolean;
  completionContext: Pick<SqlCompletionContext, "qualifier" | "qualifierParts" | "suggestTables" | "insertTable">;
  knownCatalogs?: readonly Pick<CatalogInfo, "name" | "catalog_type">[];
  knownCurrentCatalogDatabases?: readonly string[];
}): SqlCompletionCatalogDatabaseLookupTarget | undefined {
  const { completionContext } = options;
  if (!options.supportsCatalogDatabaseQualifier || !completionContext.suggestTables || completionContext.insertTable) return undefined;
  const qualifier = completionContext.qualifier?.trim();
  const qualifierParts = completionContext.qualifierParts?.filter(Boolean) ?? qualifier?.split(".").filter(Boolean) ?? [];
  if (qualifierParts.length !== 1) return undefined;
  const rawQualifier = qualifierParts[0]!;
  const matchedCatalog = options.knownCatalogs?.find((catalog) => catalog.name.toLowerCase() === rawQualifier.toLowerCase());
  if (matchedCatalog) {
    return {
      catalog: matchedCatalog.name,
      externalCatalog: isInternalDorisCatalog(matchedCatalog.catalog_type, matchedCatalog.name) ? undefined : matchedCatalog.name,
      alsoMatchesCurrentCatalogDatabase: !!findExactName(options.knownCurrentCatalogDatabases, rawQualifier),
    };
  }
  if (!options.knownCatalogs?.length) {
    const lower = rawQualifier.toLowerCase();
    if (lower === "default_catalog" || lower === "internal") {
      return {
        catalog: rawQualifier,
        externalCatalog: undefined,
        alsoMatchesCurrentCatalogDatabase: !!findExactName(options.knownCurrentCatalogDatabases, rawQualifier),
      };
    }
  }
  return undefined;
}

export function resolveSqlCompletionTableLookupTarget(options: {
  databaseType?: DatabaseType;
  currentDatabase: string;
  currentSchema?: string;
  currentCatalog?: string;
  supportsDatabaseQualifier: boolean;
  supportsDatabaseSchemaQualifier?: boolean;
  supportsCatalogDatabaseQualifier?: boolean;
  completionContext: Pick<SqlCompletionContext, "qualifier" | "qualifierParts" | "qualifierQuoted" | "prefix" | "prefixQuoted" | "suggestTables" | "insertTable">;
  knownDatabases?: readonly string[];
  knownCatalogs?: readonly Pick<CatalogInfo, "name" | "catalog_type">[];
  knownCatalogDatabases?: readonly string[];
}): SqlCompletionTableLookupTarget {
  const { completionContext } = options;
  const qualifier = completionContext.qualifier?.trim();
  const qualifierParts = completionContext.qualifierParts?.filter(Boolean) ?? qualifier?.split(".").filter(Boolean) ?? [];
  if (options.supportsCatalogDatabaseQualifier && completionContext.suggestTables && !completionContext.insertTable && qualifierParts.length >= 2) {
    const catalogQualifier = qualifierParts[qualifierParts.length - 2]!;
    const databaseQualifier = qualifierParts[qualifierParts.length - 1]!;
    const catalog = normalizeDorisExternalCatalogName(catalogQualifier, options.knownCatalogs);
    const database = findExactName(options.knownCatalogDatabases, databaseQualifier) ?? databaseQualifier;
    return {
      database,
      catalog,
      hasExplicitCatalog: true,
      filter: completionContext.prefix,
      qualifierDatabase: database,
    };
  }
  if (options.supportsDatabaseSchemaQualifier && completionContext.suggestTables && !completionContext.insertTable && qualifierParts.length >= 2) {
    const databaseQualifier = qualifierParts[qualifierParts.length - 2]!;
    const schema = qualifierParts[qualifierParts.length - 1]!;
    const database = (options.databaseType === "snowflake" ? findCaseSensitiveName(options.knownDatabases, databaseQualifier) : findExactName(options.knownDatabases, databaseQualifier)) ?? databaseQualifier;
    return {
      database,
      schema,
      filter: completionContext.prefix,
      qualifierDatabase: database,
    };
  }
  // HANA folds unquoted identifiers to uppercase, but JDBC metadata patterns
  // match the stored spelling. Keep quoted tokens and the selected schema exact.
  if (options.databaseType === "saphana" && completionContext.suggestTables) {
    return {
      database: options.currentDatabase,
      schema: qualifier ? (completionContext.qualifierQuoted?.[0] ? qualifier.replaceAll('""', '"') : qualifier.toUpperCase()) : options.currentSchema,
      filter: completionContext.prefixQuoted ? completionContext.prefix.replaceAll('""', '"') : completionContext.prefix.toUpperCase(),
    };
  }

  const qualifierIsDatabase = options.supportsDatabaseQualifier && !!qualifier && completionContext.suggestTables && !completionContext.insertTable;

  if (qualifierIsDatabase) {
    // MySQL-compatible engines, including OceanBase MySQL mode, use
    // database.table. Do not block table completion on a separate database-list
    // request when the user already typed the database qualifier.
    const database = findExactName(options.knownDatabases, qualifier) ?? qualifier;
    const inheritedCatalog = options.supportsCatalogDatabaseQualifier ? normalizeDorisExternalCatalogName(options.currentCatalog, options.knownCatalogs) : undefined;
    return {
      database,
      filter: completionContext.prefix,
      qualifierDatabase: database,
      ...(options.supportsCatalogDatabaseQualifier ? { catalog: inheritedCatalog } : {}),
    };
  }

  const inheritedCatalog = options.supportsCatalogDatabaseQualifier ? normalizeDorisExternalCatalogName(options.currentCatalog, options.knownCatalogs) : undefined;
  return {
    database: options.currentDatabase,
    schema: qualifier && completionContext.suggestTables ? (options.databaseType === "postgres" && !completionContext.qualifierQuoted?.[0] ? qualifier.toLowerCase() : qualifier) : options.currentSchema,
    filter: qualifier && completionContext.suggestTables ? completionContext.prefix : qualifier || completionContext.prefix,
    ...(options.supportsCatalogDatabaseQualifier ? { catalog: inheritedCatalog } : {}),
  };
}

export function resolveSqlCompletionRoutineLookupTarget(options: { currentDatabase: string; currentSchema?: string; supportsDatabaseSchemaQualifier?: boolean; completionContext: Pick<SqlCompletionContext, "qualifier" | "qualifierParts" | "prefix"> }): SqlCompletionRoutineLookupTarget {
  const qualifier = options.completionContext.qualifier?.trim();
  const qualifierParts = options.completionContext.qualifierParts?.filter(Boolean) ?? qualifier?.split(".").filter(Boolean) ?? [];
  const hasDatabaseQualifier = options.supportsDatabaseSchemaQualifier && qualifierParts.length >= 2;
  const database = hasDatabaseQualifier ? qualifierParts[qualifierParts.length - 2]! : options.currentDatabase;
  const schema = qualifierParts[qualifierParts.length - 1] ?? qualifier ?? options.currentSchema;

  // A qualified routine uses the qualifier as metadata scope; only the final
  // identifier fragment is the function/procedure name mask.
  return {
    database,
    schema: schema || undefined,
    mask: options.completionContext.prefix,
  };
}
