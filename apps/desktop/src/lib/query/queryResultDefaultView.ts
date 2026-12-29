import type { QueryResult } from "@/types/database";
import { queryResultMessages } from "./queryResultMessages";

/**
 * Picks the default output view for a result that has no result set.
 * Message-only results (e.g. PostgreSQL `DO $$ RAISE NOTICE $$`) open the
 * messages view; routine DML like a MySQL INSERT also carries an INFO message
 * ("Records: N ...") but keeps the established summary view.
 *
 * `statementSql` tells the two apart when the statement did report affected
 * rows: a procedural block that writes rows still owns its `DBMS_OUTPUT` /
 * `RAISE NOTICE` lines, so they open the messages view (issue #16539). Without
 * it any result reporting affected rows keeps the summary view as before.
 */
export function defaultViewForResult(result: Pick<QueryResult, "columns" | "rows" | "affected_rows" | "messages" | "server_message">, statementSql?: string): "messages" | "summary" {
  if (result.server_message === true && queryResultMessages(result).length > 0) return "messages";
  if (result.columns.length > 0 || result.rows.length > 0 || (result.messages?.length ?? 0) === 0) return "summary";
  if (result.affected_rows === 0) return "messages";
  return statementSql !== undefined && !statementIsRoutineDml(statementSql) ? "messages" : "summary";
}

/**
 * A single row-changing statement, whose server message is the driver's own
 * summary of it. `BEGIN ... END;`, `DO $$ ... $$` and `CALL` are deliberately
 * absent: their messages are written by the code the user ran.
 */
const ROUTINE_DML_KEYWORDS = new Set(["insert", "update", "delete", "merge", "upsert", "replace"]);

function statementIsRoutineDml(sql: string): boolean {
  const keyword = leadingSqlKeyword(sql);
  return keyword !== null && ROUTINE_DML_KEYWORDS.has(keyword);
}

/**
 * Statements that never render a result grid. While one of them runs the data
 * tab is an empty placeholder, so a single-statement run starts on the summary
 * tab where the in-flight status is shown (issue #12283).
 *
 * `CALL` / `EXEC` are deliberately absent: on MySQL and SQL Server they can
 * return rows, so those keep the data tab.
 */
const RESULT_GRID_FREE_KEYWORDS = new Set([
  "insert",
  "update",
  "delete",
  "merge",
  "upsert",
  "replace",
  "truncate",
  "create",
  "alter",
  "drop",
  "rename",
  "comment",
  "grant",
  "revoke",
  "commit",
  "rollback",
  "begin",
  "start",
  "set",
  "use",
  "savepoint",
  "lock",
  "unlock",
  "analyze",
  "vacuum",
  "reindex",
  "checkpoint",
  "flush",
  "reset",
  "purge",
]);

export function statementRunsWithoutResultGrid(sql: string): boolean {
  const keyword = leadingSqlKeyword(sql);
  return keyword !== null && RESULT_GRID_FREE_KEYWORDS.has(keyword);
}

function leadingSqlKeyword(sql: string): string | null {
  let index = 0;
  while (index < sql.length) {
    const character = sql[index];
    if (character === " " || character === "\t" || character === "\n" || character === "\r" || character === ";") {
      index += 1;
      continue;
    }
    if (character === "-" && sql[index + 1] === "-") {
      const lineEnd = sql.indexOf("\n", index + 2);
      index = lineEnd === -1 ? sql.length : lineEnd + 1;
      continue;
    }
    if (character === "/" && sql[index + 1] === "*") {
      const commentEnd = sql.indexOf("*/", index + 2);
      index = commentEnd === -1 ? sql.length : commentEnd + 2;
      continue;
    }
    break;
  }
  const match = /^[A-Za-z_]+/.exec(sql.slice(index));
  return match ? match[0].toLowerCase() : null;
}
