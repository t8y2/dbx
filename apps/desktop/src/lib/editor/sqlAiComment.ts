/** A comment line that asks the AI to generate SQL from the rest of the line. */
export interface AiCommentTrigger {
  /** Natural-language instruction written after `-- ?`. */
  instruction: string;
  /** End position of the comment line, used as the SQL insertion point. */
  lineTo: number;
}

const AI_COMMENT_TRIGGER_PATTERN = /^\s*--\s*\?\s*(.+?)\s*$/;

/**
 * Detect a `-- ? <instruction>` trigger when Enter is pressed on a comment line.
 *
 * Only a comment that occupies the whole line qualifies, so `SELECT 1 -- ? foo`
 * and block comments are deliberately left to the normal editor flow.
 *
 * @param line The CodeMirror line containing the cursor.
 * @param cursor Current selection head; must lie within the line.
 * @returns The parsed instruction and line end, or `null` when not a trigger.
 */
export function parseAiCommentTrigger(line: { text: string; from: number; to: number }, cursor: number): AiCommentTrigger | null {
  if (cursor < line.from || cursor > line.to) return null;
  const match = AI_COMMENT_TRIGGER_PATTERN.exec(line.text);
  if (!match?.[1] || !match[1].trim()) return null;
  // Enter with the caret still before the `--` marker (e.g. at line start) is a
  // line split, not a trigger — the user may still be typing the marker itself.
  const markerEnd = line.from + line.text.indexOf("--") + 2;
  if (cursor < markerEnd) return null;
  return { instruction: match[1], lineTo: line.to };
}

/** Fence info strings that mark a code block as SQL; other tags stay out of the editor. */
const SQL_FENCE_LANGUAGES: Record<string, true> = {
  sql: true,
  mysql: true,
  mariadb: true,
  postgres: true,
  postgresql: true,
  pgsql: true,
  psql: true,
  sqlite: true,
  sqlite3: true,
  tsql: true,
  "transact-sql": true,
  mssql: true,
  sqlserver: true,
  plsql: true,
  oracle: true,
  hive: true,
  hivesql: true,
  sparksql: true,
  bigquery: true,
  snowflake: true,
  clickhouse: true,
  duckdb: true,
  db2: true,
  redshift: true,
  trino: true,
  presto: true,
  doris: true,
  starrocks: true,
  oceanbase: true,
  opengauss: true,
  gaussdb: true,
  kingbase: true,
  dm: true,
};

/**
 * Extract the SQL statement from a generated AI answer.
 *
 * Only fenced code blocks tagged with a known SQL dialect (or with no tag at
 * all) qualify, so plain-text clarifying questions and prose never land in the
 * editor. Returns the first qualifying block, trimmed, or "" when none does.
 */
export function extractGeneratedSql(text: string): string {
  for (const match of text.matchAll(/```([^\n]*)\n([\s\S]*?)```/g)) {
    const language = (match[1] ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
    if (language && !SQL_FENCE_LANGUAGES[language]) continue;
    const body = (match[2] ?? "").trim();
    if (body) return body;
  }
  return "";
}
