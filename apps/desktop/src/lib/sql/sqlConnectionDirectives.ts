import { connectionConfigFingerprint } from "@/lib/connection/connectionDatabaseInfo";
import { splitSqlStatementRanges } from "./sqlStatementRanges";
import { tokenizeSqlSemantic } from "./semantic/tokens";
import type { SqlStatementSyntaxDialect } from "./sqlParameters";
import type { MultiDbExecutionTarget } from "@/types/sqlExecution";
import type { ConnectionConfig, DatabaseType } from "@/types/database";
import { effectiveDatabaseTypeForConnection } from "@/lib/database/jdbcDialect";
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

// A directive is a standalone line comment, never a line inside a quoted
// literal, dollar body or block comment. Ordinary SQL avoids tokenization.
export function parseConnectionSections(sql: string, dialect: SqlStatementSyntaxDialect = "mysql"): SqlSection[] | "invalid" | undefined {
  if (!/--[ \t]*@dbx\b/i.test(sql)) return;
  const mysql = dialect === "mysql";
  const tokens = tokenizeSqlSemantic(sql, dialect, { mysqlBackslashEscape: mysql });
  // A semicolon inside a stored routine is not a safe routing boundary.
  // Use the same dialect-aware statement ranges as the editor (including
  // MySQL DELIMITER and BEGIN/END bodies) and reject embedded directives.
  const statements = splitSqlStatementRanges(sql, dialect === "soql" ? undefined : dialect);
  let statementIndex = 0;
  const sections: SqlSection[] = [];
  let marker: { name: string; end: number } | undefined;
  let lastStatementToken: string | undefined;
  let hasStatement = false;
  function finish(end: number) {
    if (!marker || !hasStatement) return false;
    const text = sql.slice(marker.end, end);
    sections.push({ name: marker.name, sql: text.trim(), offset: marker.end + text.length - text.trimStart().length });
    return true;
  }
  for (const token of tokens) {
    if (token.kind !== "comment" || /^\/\*[!+]/.test(token.text)) {
      lastStatementToken = token.text;
      if (token.text !== ";") hasStatement = true;
      continue;
    }
    if (!/^--[ \t]*@dbx\b/i.test(token.text)) continue;
    const { start, end } = token.span;
    while (statementIndex < statements.length && statements[statementIndex]!.to <= start) statementIndex++;
    if (statementIndex < statements.length && statements[statementIndex]!.from < start) return "invalid";
    let lineStart = start;
    while (lineStart > 0 && sql[lineStart - 1] !== "\n" && sql[lineStart - 1] !== "\r") lineStart--;
    const name = /^--[ \t]+@dbx[ \t]+connection[ \t]*=[ \t]*(.+)$/i.exec(token.text)?.[1].trim();
    if (!name || token.depth !== 0 || sql.slice(lineStart, start).trim()) return "invalid";
    // Never infer a target for a SQL prefix or change connections mid-statement.
    if (marker ? lastStatementToken !== ";" || !finish(start) : hasStatement) return "invalid";
    marker = { name, end };
    lastStatementToken = undefined;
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
  const sections = parseConnectionSections(sql, dialect);
  if (!sections) return;
  if (sections === "invalid") return { steps: [], error: "multiDbExecute.scriptInvalid" };
  const steps: SqlConnectionStep[] = [];
  for (const section of sections) {
    const matches = connections.filter((connection) => connection.name === section.name);
    const config = matches[0];
    if (matches.length !== 1 || !config) return { steps: [], error: "multiDbExecute.scriptConnection" };
    if (!databaseType || effectiveDatabaseTypeForConnection(config) !== databaseType) return { steps: [], error: "multiDbExecute.targetTypeMismatch" };
    const target = normalizeSqlExecutionTarget(config, source?.connectionId === config.id ? source : { connectionId: config.id, database: targetDefaultDatabase(config) });
    steps.push({ ...section, target, identity: scriptConnectionIdentity(config) });
  }
  return { steps };
}
