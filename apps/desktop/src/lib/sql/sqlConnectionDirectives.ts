import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { isMysqlRoutineBlockDatabase, isSqliteTriggerBlockDatabase, splitSqlStatementRanges } from "./sqlStatementRanges";
import { matchDollarQuoteTag, tokenizeSqlSemantic } from "./semantic/tokens";
import { SQL_REGION_DOLLAR_QUOTES, SQL_REGION_STRING_POLICIES } from "@/lib/editor/sqlRegionDialectPolicy";
import type { SqlStatementSyntaxDialect } from "./sqlParameters";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import type { ConnectionConfig, DatabaseType } from "@/types/database";
import { codeMirrorSqlDialectForConnection, effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
import { normalizeSqlExecutionTarget, targetDefaultDatabase } from "@/lib/database/sqlExecutionTargetCapabilities";

interface SqlSection {
  name: string;
  sql: string;
  offset: number;
}

export interface SqlConnectionStep extends SqlSection {
  target: MultiDbExecutionTarget;
  identity: string;
}

export type SqlConnectionScript = { steps: SqlConnectionStep[]; error?: undefined } | { steps: []; error: string };

export function hasConnectionScript(sql: string | undefined, connection?: ConnectionConfig): boolean {
  return !!sql && parseConnectionSections(sql, codeMirrorSqlDialectForConnection(connection), effectiveDatabaseTypeForConnection(connection)) !== undefined;
}

// Match the file splitter. PostgreSQL permits high-bit bytes in both tags
// and unquoted identifiers, including characters outside Unicode ID_Continue.
const POSTGRES_TAG = /\$(?:[A-Za-z_\x80-\uFFFF][\w\x80-\uFFFF]*)?\$/y;
function postgresTagAt(sql: string, index: number) {
  if (index > 0 && /[\w$\x80-\uFFFF]/.test(sql[index - 1])) return;
  POSTGRES_TAG.lastIndex = index;
  return POSTGRES_TAG.exec(sql)?.[0];
}

// A directive is a standalone line comment, never a line inside a quoted
// literal, dollar body or block comment. Ordinary SQL avoids tokenization.
export function parseConnectionSections(sql: string, dialect: SqlStatementSyntaxDialect = "mysql", databaseType?: DatabaseType): SqlSection[] | "invalid" | undefined {
  if (!/--[ \t]*@dbx\b/i.test(sql)) return;
  // The editor highlighter falls back to MySQL for Oracle. Routing needs the
  // actual SQL grammar for q-quoted strings, PL/SQL blocks and slash lines.
  if (databaseType === "oracle" || databaseType === "oceanbase-oracle") dialect = "oracle";
  // SQLite uses the MySQL highlighter but its backslashes are literal.
  // Kingbase uses the selected compatibility dialect for lexical rules.
  const profile = databaseType && databaseType !== "kingbase" ? databaseType : dialect === "soql" ? undefined : dialect;
  const sqlite = isSqliteTriggerBlockDatabase(profile);
  // A MySQL highlighter does not imply MySQL backslash escapes. These
  // tagged dialects follow the PostgreSQL distinction between '...' and E'...'.
  const postgresStrings = profile && SQL_REGION_DOLLAR_QUOTES[profile] === "tagged" && SQL_REGION_STRING_POLICIES[profile] === "escape";
  const parser = sqlite ? profile : postgresStrings ? "postgres" : dialect;
  const postgresTags = dialect === "postgres" || (databaseType === "kingbase" && dialect === "oracle") || (profile && SQL_REGION_DOLLAR_QUOTES[profile] === "tagged");
  const disableDollarQuotes = profile === "oceanbase-oracle" || sqlite || profile === "gbase" || isMysqlRoutineBlockDatabase(profile);
  const tags = new Map<number, string>();
  // A semicolon inside a stored routine is not a safe routing boundary.
  // Use the same dialect-aware statement ranges as the editor (including
  // MySQL DELIMITER and BEGIN/END bodies) and reject embedded directives.
  // Reuse only the opener offsets seen by that scan, so DELIMITER $$ and
  // custom terminators can never hide comments from the semantic tokenizer.
  const statements = splitSqlStatementRanges(sql, parser === "soql" ? undefined : parser, {
    dollarQuoteTagAt(input, index) {
      if (disableDollarQuotes) return;
      const tag = postgresTags ? postgresTagAt(input, index) : matchDollarQuoteTag(input, index);
      if (!tag) return;
      tags.set(index, tag);
      return tag;
    },
  });
  const tokens = tokenizeSqlSemantic(sql, parser, { mysqlBackslashEscape: parser === "mysql" || parser === "clickhouse", dollarQuoteTagAt: (_, index) => tags.get(index) });
  let statementIndex = 0;
  const sections: SqlSection[] = [];
  let marker: { name: string; end: number } | undefined;
  let terminated = false;
  let hasStatement = false;
  function finish(end: number) {
    if (!marker || !hasStatement) return false;
    const text = sql.slice(marker.end, end);
    sections.push({ name: marker.name, sql: text.trim(), offset: marker.end + text.length - text.trimStart().length });
    return true;
  }
  for (const token of tokens) {
    const { start, end } = token.span;
    while (statementIndex < statements.length && statements[statementIndex]!.to <= start) statementIndex++;
    if (token.kind !== "comment" || /^\/\*[!+]/.test(token.text)) {
      // Only a separator excluded from executable statement ranges can end a
      // section. A GO identifier or division operator belongs to its statement.
      const separator = (dialect === "sqlserver" && token.normalized === "go") || (dialect === "oracle" && token.text === "/");
      if (marker && separator && token.depth === 0 && (statements[statementIndex]?.from ?? sql.length) >= end) {
        // The SQL Server executor supports bare GO, not a repetition count.
        if (!hasStatement || (dialect === "sqlserver" && /^[ \t]+\d/.test(sql.slice(end)))) return "invalid";
        terminated = true;
        continue;
      }
      terminated = token.text === ";";
      if (!terminated) hasStatement = true;
      continue;
    }
    if (!/^--[ \t]*@dbx\b/i.test(token.text)) continue;
    if (statementIndex < statements.length && statements[statementIndex]!.from < start) return "invalid";
    let lineStart = start;
    while (lineStart > 0 && sql[lineStart - 1] !== "\n" && sql[lineStart - 1] !== "\r") lineStart--;
    const name = /^--[ \t]+@dbx[ \t]+connection[ \t]*=[ \t]*(.+)$/i.exec(token.text)?.[1].trim();
    if (!name || token.depth !== 0 || sql.slice(lineStart, start).trim()) return "invalid";
    // Never infer a target for a SQL prefix or change connections mid-statement.
    if (marker ? !terminated || !finish(start) : hasStatement) return "invalid";
    marker = { name, end };
    terminated = false;
    hasStatement = false;
  }
  if (!marker) return;
  return finish(sql.length) ? sections : "invalid";
}

// The regular connection fingerprint intentionally excludes some editor
// preferences. Include dialect and default schema because they affect routing.
export function scriptConnectionIdentity(config: ConnectionConfig): string {
  return JSON.stringify([connectionConfigFingerprint(config), effectiveDatabaseTypeForConnection(config), config.default_schema, config.jdbc_dialect]);
}

export function planConnectionScript(sql: string, dialect: SqlStatementSyntaxDialect | undefined, connections: readonly ConnectionConfig[], databaseType: DatabaseType | undefined, source?: MultiDbExecutionTarget): SqlConnectionScript | undefined {
  const sections = parseConnectionSections(sql, dialect, databaseType);
  if (!sections) return;
  if (sections === "invalid") return { steps: [], error: "multiDbExecute.scriptInvalid" };
  const steps: SqlConnectionStep[] = [];
  for (const section of sections) {
    const matches = connections.filter((connection) => connection.name === section.name);
    const config = matches[0];
    if (matches.length !== 1 || !config) return { steps: [], error: "multiDbExecute.scriptConnection" };
    if (!databaseType || effectiveDatabaseTypeForConnection(config) !== databaseType) return { steps: [], error: "multiDbExecute.targetTypeMismatch" };
    const target = normalizeSqlExecutionTarget(config, source?.connectionId === config.id ? source : { connectionId: config.id, database: targetDefaultDatabase(config), schema: config.default_schema });
    steps.push({ ...section, target, identity: scriptConnectionIdentity(config) });
  }
  return { steps };
}
