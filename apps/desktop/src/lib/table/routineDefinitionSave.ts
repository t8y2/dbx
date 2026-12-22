import type { ConnectionConfig, DatabaseType, QueryTab } from "@/types/database";
import type { SqlExecutionOutcome } from "@/lib/sql/sqlExecutionOutcome";
import type { SqlExecutionOverride } from "@/lib/sql/sqlExecutionTarget";
import * as api from "@/lib/backend/api";
import { effectiveDatabaseTypeForConnection, kingbaseSqlDatabaseType } from "@/lib/database/jdbcDialect";
import { databaseObjectCapabilities } from "@/lib/database/databaseObjectCapabilities";
import { sqlStatementWithoutLeadingComments } from "@/lib/sql/sqlCompletionLookupTarget";
import { splitSqlStatementRanges } from "@/lib/sql/sqlStatementRanges";
import { tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";

type RoutineKind = "PROCEDURE" | "FUNCTION";

/** What "Save to database" does with a SQL Server script. */
export interface SqlServerRoutineSavePlan {
  from: number;
  to: number;
  /** Statements the save leaves out, because they neither define a routine nor belong to one. */
  skipped: Array<{ from: number; to: number }>;
  /** `SET NOEXEC ON` or `PARSEONLY ON` covers a definition, so running it would create nothing. */
  suppressed: boolean;
}

const sqlServerDataOrObjectKeywords = new Set(["select", "insert", "update", "delete", "merge", "truncate", "create", "alter", "drop", "exec", "execute", "backup", "restore", "kill", "shutdown", "bulk", "dbcc", "grant", "deny", "revoke"]);
const sqlServerExtendedProperty = /^exec(?:ute)?\s+(?:\[?sys\]?\.)?\[?sp_(?:add|update|drop)extendedproperty\b/i;

/** Whether a statement only prepares or completes a routine: session options, `USE`, permissions, documentation, or dropping the old version. */
function supportsSqlServerRoutine(words: string[], sql: string): boolean {
  const count = (keywords: readonly string[]) => words.filter((word) => keywords.includes(word)).length;
  switch (words[0]) {
    case "use":
    case "set":
    case "print":
      return !words.slice(1).some((word) => sqlServerDataOrObjectKeywords.has(word));
    case "grant":
    case "deny":
    case "revoke":
      return count(["grant", "deny", "revoke"]) <= 2 && !words.includes("drop");
    case "exec":
    case "execute":
      return sqlServerExtendedProperty.test(sql) && count(["exec", "execute"]) === 1 && count(["insert", "update", "delete", "merge", "truncate", "drop"]) === 0;
    case "if":
    case "drop":
      return words.includes("drop") && words.every((word, index) => word !== "drop" || ["function", "procedure", "proc"].includes(words[index + 1] ?? "")) && count(["insert", "update", "delete", "merge", "truncate", "exec", "execute", "create", "alter"]) === 0;
    default:
      return false;
  }
}

/** Plans the save of every routine a SQL Server script defines, or returns nothing when it defines none. */
export function planSqlServerRoutineSave(sql: string): SqlServerRoutineSavePlan | undefined {
  if (!/\b(?:procedure|proc|function)\b/i.test(sql)) return;
  let from: number | undefined;
  let to = 0;
  let defined = false;
  let suppressing = false;
  let suppressed = false;
  const skipped: SqlServerRoutineSavePlan["skipped"] = [];
  for (const range of splitSqlStatementRanges(sql, "sqlserver")) {
    if (routineDefinitionKind(range.sql, "sqlserver")) {
      defined = true;
      suppressed ||= suppressing;
    } else {
      const tokens = tokenizeSqlSemantic(range.sql, "sqlserver").filter((token) => token.kind !== "comment" && token.text !== ";");
      if (tokens.length === 0) continue;
      const words = tokens.map((token) => token.normalized);
      if (!supportsSqlServerRoutine(words, sqlStatementWithoutLeadingComments(range.sql))) {
        skipped.push({ from: range.from, to: range.to });
        continue;
      }
      const option = words.findIndex((word) => word === "noexec" || word === "parseonly");
      if (words[0] === "set" && option > 0) suppressing = words.slice(option).find((word) => word === "on" || word === "off") === "on";
    }
    from ??= range.from;
    to = range.to;
  }
  if (!defined || from === undefined) return;
  return { from, to, skipped, suppressed };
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
  const databaseType = kingbaseSqlDatabaseType(connection) ?? effectiveDatabaseTypeForConnection(connection);
  return databaseType === "sqlserver" ? !!planSqlServerRoutineSave(tab.sql) : !!routineDefinitionKind(tab.sql, databaseType);
}

interface RoutineDefinitionSaveContext {
  connection: ConnectionConfig;
  tabs: QueryTab[];
  execute: (sql: SqlExecutionOverride, options: { tabId: string }) => Promise<SqlExecutionOutcome>;
  isCurrent?: () => boolean;
}

/** Saves the routine definitions of a tab, preserving the ordinary execution guards, errors and metadata refresh. */
export async function saveRoutineDefinitionToDatabase(tab: QueryTab, sql: string, { connection, tabs, execute, isCurrent = () => true }: RoutineDefinitionSaveContext): Promise<SqlExecutionOutcome | undefined> {
  if (!isCurrent() || tab.isExecuting || tab.isCancelling || tab.isExplaining || !canSaveRoutineToDatabase({ ...tab, sql }, connection)) return;
  const databaseType = kingbaseSqlDatabaseType(connection) ?? effectiveDatabaseTypeForConnection(connection);
  if (databaseType === "sqlserver") {
    const plan = planSqlServerRoutineSave(sql);
    if (!plan || plan.suppressed) return;
    // Blank out what is not part of the save, so error positions still match the editor.
    let source = sql;
    for (const { from, to } of plan.skipped) source = source.slice(0, from) + source.slice(from, to).replace(/[^\r\n]/g, " ") + source.slice(to);
    return execute({ fullSql: source, selectedSql: source.slice(plan.from, plan.to), cursorPos: plan.from, selectionFrom: plan.from, selectionTo: plan.to }, { tabId: tab.id });
  }
  const kind = routineDefinitionKind(sql, databaseType);
  const { connectionId, database, schema, catalog } = tab;
  const statement = await api.findStatementAtCursor(sql, 0, databaseType);
  if (!isCurrent() || !tabs.includes(tab) || tab.connectionId !== connectionId || tab.database !== database || tab.schema !== schema || tab.catalog !== catalog || tab.objectSource || tab.sourceLoad || tab.sourceView || tab.isExecuting || tab.isCancelling || tab.isExplaining) return;
  if (!statement.trim() || routineDefinitionKind(statement, databaseType) !== kind) return;
  const from = sql.indexOf(statement);
  const source = from < 0 ? statement : { fullSql: sql, selectedSql: statement, cursorPos: from, selectionFrom: from, selectionTo: from + statement.length };
  return execute(source, { tabId: tab.id });
}
