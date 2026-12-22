import type { ConnectionConfig, DatabaseType, QueryTab } from "@/types/database";
import type { SqlExecutionOutcome } from "@/lib/sql/sqlExecutionOutcome";
import type { SqlExecutionOverride } from "@/lib/sql/sqlExecutionTarget";
import * as api from "@/lib/backend/api";
import { effectiveDatabaseTypeForConnection, kingbaseSqlDatabaseType } from "@/lib/database/jdbcDialect";
import { databaseObjectCapabilities } from "@/lib/database/databaseObjectCapabilities";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

type RoutineKind = "PROCEDURE" | "FUNCTION";

interface LocatedRoutineDefinition {
  kind: RoutineKind;
  /** Where execution starts: the preamble when there is one, otherwise the definition. */
  from: number;
  definitionFrom: number;
}

/**
 * Session options that scripts generated for SQL Server set ahead of a module. Only options that
 * leave the following `CREATE` running normally belong here: `NOEXEC` or `PARSEONLY`, for example,
 * would report a successful save without creating anything.
 */
const sqlServerPreambleOptions = new Set(["ansi_nulls", "ansi_padding", "ansi_warnings", "arithabort", "concat_null_yields_null", "nocount", "numeric_roundabort", "quoted_identifier", "xact_abort"]);

/** Whether a statement only prepares the session: `SET <options> ON|OFF`, or `USE` of the tab's own database. */
function isSqlServerRoutinePreamble(sql: string, database: string | undefined): boolean {
  const tokens = tokenizeSqlSemantic(sql, "sqlserver").filter((token) => token.kind !== "comment" && token.text !== ";");
  if (tokens.length === 0) return false;
  let index = 0;
  while (index < tokens.length) {
    const keyword = tokens[index++]?.normalized;
    if (keyword === "use") {
      const target = tokens[index++]?.text.replace(/^\[(.*)\]$/s, (_, name: string) => name.replaceAll("]]", "]"));
      if (!target || !database || target.toLowerCase() !== database.toLowerCase()) return false;
      continue;
    }
    if (keyword !== "set") return false;
    do {
      if (!sqlServerPreambleOptions.has(tokens[index++]?.normalized ?? "")) return false;
    } while (tokens[index]?.text === "," && ++index);
    if (!["on", "off"].includes(tokens[index++]?.normalized ?? "")) return false;
  }
  return true;
}

/**
 * Finds the routine definition a script starts with. SQL Server scripts usually open with
 * `USE` and `SET` batches because `CREATE` has to be the first statement of its own batch.
 */
function locateRoutineDefinition(sql: string, databaseType?: DatabaseType, database?: string): LocatedRoutineDefinition | undefined {
  const leadingKind = routineDefinitionKind(sql, databaseType);
  if (leadingKind) return { kind: leadingKind, from: 0, definitionFrom: 0 };
  if (databaseType !== "sqlserver" || !/\b(?:procedure|proc|function)\b/i.test(sql)) return;
  const ranges = splitSqlStatementRanges(sql, databaseType);
  const definition = ranges.find((range) => !isSqlServerRoutinePreamble(range.sql, database));
  const kind = definition && routineDefinitionKind(definition.sql, databaseType);
  if (kind) return { kind, from: ranges[0]!.from, definitionFrom: definition.from };
}

/** Recognizes the leading definition only; execution uses the backend's complete statement boundary. */
export function routineDefinitionKind(sql: string, databaseType?: DatabaseType): RoutineKind | undefined {
  if (!databaseType || !/\b(?:procedure|proc|function)\b/i.test(sql)) return;
  const capabilities = databaseObjectCapabilities(databaseType).sourceReadable;
  if (!capabilities.includes("PROCEDURE") && !capabilities.includes("FUNCTION") && !capabilities.includes("FUNCTION_INTERNAL")) return;
  const first = splitSqlStatementRanges(sql, databaseType)[0]?.sql;
  if (!first) return;
  const tokens = tokenizeSqlSemantic(first, databaseType).filter((token) => token.kind !== "comment");
  let index = 0;
  const operation = tokens[index++]?.normalized;
  if (operation !== "create" && operation !== "alter" && operation !== "recreate") return;
  if (operation === "create" && tokens[index]?.normalized === "or") {
    index += 1;
    if (!["replace", "alter"].includes(tokens[index++]?.normalized ?? "")) return;
  }
  while (["editionable", "noneditionable", "force"].includes(tokens[index]?.normalized ?? "")) index += 1;
  if (tokens[index]?.normalized === "definer") {
    index += 1;
    if (tokens[index++]?.text !== "=") return;
    if (!tokens[index]) return;
    const account = tokens[index++].normalized;
    if (account === "current_user" && tokens[index]?.text === "(" && tokens[index + 1]?.text === ")") index += 2;
    if (tokens[index]?.text === "@") index += 2;
  }
  const keyword = tokens[index]?.normalized;
  if ((keyword === "procedure" || keyword === "proc") && capabilities.includes("PROCEDURE")) return "PROCEDURE";
  if (keyword === "function" && (capabilities.includes("FUNCTION") || capabilities.includes("FUNCTION_INTERNAL"))) return "FUNCTION";
}

export function canSaveRoutineToDatabase(tab: QueryTab, connection?: ConnectionConfig): boolean {
  if (tab.mode !== "query" || tab.objectSource || tab.sourceLoad || tab.sourceView || !connection || connection.id !== tab.connectionId) return false;
  return !!locateRoutineDefinition(tab.sql, kingbaseSqlDatabaseType(connection) ?? effectiveDatabaseTypeForConnection(connection), tab.database);
}

interface RoutineDefinitionSaveContext {
  connection: ConnectionConfig;
  tabs: QueryTab[];
  execute: (sql: SqlExecutionOverride, options: { tabId: string }) => Promise<SqlExecutionOutcome>;
  isCurrent?: () => boolean;
}

/** Saves the definition together with the session preamble it depends on, preserving the ordinary execution guards, errors and metadata refresh. */
export async function saveRoutineDefinitionToDatabase(tab: QueryTab, sql: string, { connection, tabs, execute, isCurrent = () => true }: RoutineDefinitionSaveContext): Promise<SqlExecutionOutcome | undefined> {
  if (!isCurrent() || tab.isExecuting || tab.isCancelling || tab.isExplaining || !canSaveRoutineToDatabase({ ...tab, sql }, connection)) return;
  const databaseType = kingbaseSqlDatabaseType(connection) ?? effectiveDatabaseTypeForConnection(connection);
  const definition = locateRoutineDefinition(sql, databaseType, tab.database);
  if (!definition) return;
  const { connectionId, database, schema, catalog } = tab;
  const statement = await api.findStatementAtCursor(sql, definition.definitionFrom, databaseType);
  if (!isCurrent() || !tabs.includes(tab) || tab.connectionId !== connectionId || tab.database !== database || tab.schema !== schema || tab.catalog !== catalog || tab.objectSource || tab.sourceLoad || tab.sourceView || tab.isExecuting || tab.isCancelling || tab.isExplaining) return;
  if (!statement.trim() || routineDefinitionKind(statement, databaseType) !== definition.kind) return;
  const statementFrom = sql.indexOf(statement, definition.definitionFrom);
  const hasPreamble = definition.from < definition.definitionFrom;
  const from = hasPreamble ? definition.from : statementFrom;
  const to = statementFrom + statement.length;
  const source = statementFrom < 0 ? (hasPreamble ? sql.slice(definition.from, definition.definitionFrom) + statement : statement) : { fullSql: sql, selectedSql: sql.slice(from, to), cursorPos: from, selectionFrom: from, selectionTo: to };
  return execute(source, { tabId: tab.id });
}
