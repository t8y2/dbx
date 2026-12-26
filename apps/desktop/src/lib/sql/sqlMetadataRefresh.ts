import { tokenizeSqlSemantic, tokenIsIdentifier, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";

export type SqlMetadataRefreshScope = "none" | "connection" | "database";
export type SqlMetadataRefreshTarget = { scope: "none" } | { scope: "connection" } | { scope: "database"; schema?: string };

const DATABASE_DDL_RE = /\b(CREATE|DROP)\s+DATABASE\b/i;
const SCHEMA_DDL_RE = /\b(CREATE|DROP)\s+SCHEMA\b/i;
const OBJECT_DDL_RE = /\b(CREATE|ALTER|DROP|RENAME)\s+(OR\s+REPLACE\s+)?(((GLOBAL|LOCAL)\s+)?TEMP(ORARY)?\s+)?(MATERIALIZED\s+)?(TABLE|VIEW|INDEX|SEQUENCE|PROCEDURE|FUNCTION|TRIGGER|TYPE)\b/i;
const MYSQL_DEFINER_ACCOUNT = "(?:`(?:``|[^`])*`|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\"|[^\\s@]+)";
const ROUTINE_DDL_HEADER_RE = new RegExp(`\\b(?:CREATE|ALTER|RECREATE)\\s+(?:(?:OR\\s+(?:REPLACE|ALTER)|EDITIONABLE|NONEDITIONABLE|FORCE)\\s+)*(?:DEFINER\\s*=\\s*(?:CURRENT_USER(?:\\(\\))?|${MYSQL_DEFINER_ACCOUNT}(?:\\s*@\\s*${MYSQL_DEFINER_ACCOUNT})?)\\s+)?(?:PROCEDURE|PROC|FUNCTION)\\b`, "i");
const EXPLICIT_TEMP_OBJECT_DDL_RE = /\b(?:CREATE|ALTER|DROP|RENAME)\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+(?:TABLE|VIEW|INDEX)\b/i;
const SQLSERVER_TEMP_TABLE_DDL_RE = /\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:\[##?[^\]]+\]|##?[A-Za-z_][\w$#]*)/i;
const OBJECT_NAME_DDL_RE =
  /\b(?:CREATE|ALTER|DROP|RENAME)\s+(?:OR\s+REPLACE\s+)?(?:(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+)?(?:MATERIALIZED\s+)?(?:TABLE|VIEW|SEQUENCE|PROCEDURE|FUNCTION|TRIGGER|TYPE)\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?((?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*)\s*\.\s*(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][\w$]*))/i;
const CREATE_INDEX_HEADER = /^(?:CREATE)(?:\s+OR\s+REPLACE)?(?:\s+UNIQUE)?(?:\s+(?:FULLTEXT|SPATIAL|BITMAP|CLUSTERED|NONCLUSTERED|XML|(?:CLUSTERED\s+|NONCLUSTERED\s+)?COLUMNSTORE|PRIMARY\s+XML))?\s+INDEX\b/i;

export function createIndexTable(sql: string, dialect = "generic") {
  if (!/^\s*(?:CREATE\b|--|\/\*|#)/i.test(sql)) return undefined;
  const tokens = tokenizeSqlSemantic(sql, dialect, { squareBracketsAsDelimiters: dialect !== "sqlserver" && dialect !== "sqlite" }).filter((token) => token.kind !== "comment");
  const header = [];
  for (const token of tokens) {
    if (token.kind !== "word") return undefined;
    header.push(token.text);
    if (token.normalized === "index") break;
  }
  if (!CREATE_INDEX_HEADER.test(header.join(" "))) return undefined;
  const on = tokens.findIndex((token, index) => index >= header.length && token.depth === 0 && (token.text === ";" || (token.kind === "word" && token.normalized === "on")));
  if (on < 0 || tokens[on]?.normalized !== "on") return undefined;

  const parts: { name: string; quoted: boolean }[] = [];
  let position = on + 1;
  if (tokens[position]?.kind === "word" && tokens[position]?.normalized === "only") position++;
  while (tokenIsIdentifier(tokens[position])) {
    const token = tokens[position]!;
    parts.push({ name: unquoteSqlSemanticIdentifier(token), quoted: token.kind === "quoted_identifier" });
    position++;
    if (tokens[position]?.text !== ".") break;
    position++;
  }
  if (tokens[position]?.kind === "word" && tokens[position]?.normalized === "using" && tokenIsIdentifier(tokens[position + 1])) position += 2;
  if (!parts.length || parts.length > 3 || tokens[position]?.text !== "(") return undefined;
  // SQLite puts the optional schema on the index name, never on its table.
  const indexNameStart = tokens[header.length]?.normalized === "if" ? header.length + 3 : header.length;
  if (dialect === "sqlite" && parts.length === 1 && tokens[indexNameStart + 1]?.text === ".") {
    const schema = tokens[indexNameStart];
    if (tokenIsIdentifier(schema)) parts.unshift({ name: unquoteSqlSemanticIdentifier(schema), quoted: schema.kind === "quoted_identifier" });
  }
  return parts;
}

const SQLSERVER_TEMP_TABLE_TOKEN_RE = /(\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?)(\[?)(##?)([A-Za-z_][\w$#]*)(\]?)/gi;
const TEMP_HASH_PLACEHOLDER = "\u0000dbx-temp-hash\u0000";

function stripSqlMetadataComments(sql: string): string {
  return sql
    .replace(SQLSERVER_TEMP_TABLE_TOKEN_RE, (_match, prefix: string, openBracket: string, hashes: string, name: string, closeBracket: string) => {
      return `${prefix}${openBracket}${hashes.replaceAll("#", TEMP_HASH_PLACEHOLDER)}${name}${closeBracket}`;
    })
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--.*$/gm, " ")
    .replace(/#.*$/gm, " ")
    .replaceAll(TEMP_HASH_PLACEHOLDER, "#");
}

export function sqlMetadataRefreshScope(sql: string): SqlMetadataRefreshScope {
  return sqlMetadataRefreshTarget(sql).scope;
}

function splitSqlMetadataStatements(sql: string): string[] {
  return stripSqlMetadataComments(sql)
    .split(";")
    .map((stmt) => stmt.trim())
    .filter(Boolean);
}

function unquoteIdentifier(identifier: string): string {
  const trimmed = identifier.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("`") && trimmed.endsWith("`")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function tableNameFromDdlStatement(statement: string): string | undefined {
  const tokens = tokenizeSqlSemantic(statement, "generic").filter((token) => token.kind !== "comment");
  let index = 0;
  while (index < tokens.length && !(tokens[index]?.kind === "word" && ["create", "alter", "drop", "rename"].includes(tokens[index]!.normalized))) index++;
  if (index >= tokens.length) return undefined;
  index++;
  while (tokens[index]?.kind === "word" && ["or", "replace", "global", "local", "temp", "temporary"].includes(tokens[index]!.normalized)) index++;
  if (tokens[index]?.normalized !== "table") return undefined;
  index++;
  if (tokens[index]?.normalized === "if") {
    index++;
    if (tokens[index]?.normalized === "not") index++;
    if (tokens[index]?.normalized !== "exists") return undefined;
    index++;
  }
  if (tokens[index]?.normalized === "only") index++;

  const parts: string[] = [];
  while (tokenIsIdentifier(tokens[index])) {
    parts.push(unquoteSqlSemanticIdentifier(tokens[index]!));
    index++;
    if (tokens[index]?.text !== ".") return parts[parts.length - 1];
    index++;
  }
  return undefined;
}

function schemaFromQualifiedName(qualifiedName: string): string | undefined {
  const schema = qualifiedName.split(".")[0]?.trim();
  return schema ? unquoteIdentifier(schema) : undefined;
}

function schemaFromObjectDdl(statement: string): string | undefined {
  // Normalize only the metadata classifier's header; executable SQL stays unchanged.
  const normalized = statement.replace(ROUTINE_DDL_HEADER_RE, "CREATE PROCEDURE");
  const indexTable = createIndexTable(statement, "sqlserver");
  if (indexTable && indexTable.length > 1) return indexTable[indexTable.length - 2]?.name;
  const match = normalized.match(OBJECT_NAME_DDL_RE);
  return match?.[1] ? schemaFromQualifiedName(match[1]) : undefined;
}

function isTemporaryObjectDdl(statement: string): boolean {
  return EXPLICIT_TEMP_OBJECT_DDL_RE.test(statement) || SQLSERVER_TEMP_TABLE_DDL_RE.test(statement);
}

export function sqlTemporaryTableDdlChanges(sql: string): Array<{ name: string; action: "create" | "drop" }> {
  const changes: Array<{ name: string; action: "create" | "drop" }> = [];
  const seen = new Set<string>();
  for (const statement of splitSqlMetadataStatements(sql)) {
    if (!isTemporaryObjectDdl(statement)) continue;
    const table = tableNameFromDdlStatement(statement);
    if (!table) continue;
    const key = table.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    changes.push({ name: table, action: /^\s*drop\b/i.test(statement) ? "drop" : "create" });
  }
  return changes;
}

export function sqlTableDdlInvalidationNames(sql: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const statement of splitSqlMetadataStatements(sql)) {
    if (!OBJECT_DDL_RE.test(statement) && !isTemporaryObjectDdl(statement) && !/\b(?:CREATE|ALTER|DROP|RENAME)\s+TABLE\b/i.test(statement)) continue;
    const table = tableNameFromDdlStatement(statement);
    if (!table) continue;
    const key = table.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(table);
  }
  return names;
}

function statementHasOnCommitDrop(statement: string): boolean {
  const tokens = tokenizeSqlSemantic(statement, "generic").filter((token) => token.kind !== "comment");
  for (let index = 0; index < tokens.length - 2; index++) {
    if (tokens[index]?.normalized === "on" && tokens[index + 1]?.normalized === "commit" && tokens[index + 2]?.normalized === "drop") return true;
  }
  return false;
}

/** Temporary tables that PostgreSQL drops when the current transaction ends. */
export function sqlOnCommitDropTableNames(sql: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const statement of splitSqlMetadataStatements(sql)) {
    if (!isTemporaryObjectDdl(statement) || !statementHasOnCommitDrop(statement)) continue;
    const table = tableNameFromDdlStatement(statement);
    if (!table) continue;
    const key = table.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(table);
  }
  return names;
}

export function sqlTransactionBoundary(statement: string): { action: "begin" | "commit" | "rollback"; open: boolean } | undefined {
  const tokens = tokenizeSqlSemantic(statement, "generic").filter((token) => token.kind !== "comment");
  const command = tokens.map((token) => token.normalized).join(" ");
  if (/^(?:begin|start transaction)(?: |$)/.test(command)) return { action: "begin", open: true };
  if (/^rollback\s+to\b/.test(command)) return undefined;
  const match = /^(commit|end|rollback|abort)(?: (?:work|transaction))?(?: and (chain|no chain))?$/.exec(command);
  if (!match) return undefined;
  return { action: match[1] === "commit" || match[1] === "end" ? "commit" : "rollback", open: match[2] === "chain" };
}

export function sqlTransactionEndKind(sql: string): "commit" | "rollback" | undefined {
  let kind: "commit" | "rollback" | undefined;
  for (const statement of splitSqlMetadataStatements(sql)) {
    const boundary = sqlTransactionBoundary(statement);
    if (boundary?.action === "commit" || boundary?.action === "rollback") kind = boundary.action;
  }
  return kind;
}

export function sqlMetadataRefreshTarget(sql: string, activeSchema?: string): SqlMetadataRefreshTarget {
  const statements = splitSqlMetadataStatements(sql);
  if (statements.some((stmt) => DATABASE_DDL_RE.test(stmt))) return { scope: "connection" };

  const schemaTargets = new Set<string>();
  let hasDatabaseRefresh = false;

  for (const statement of statements) {
    if (SCHEMA_DDL_RE.test(statement)) {
      hasDatabaseRefresh = true;
      continue;
    }
    if (!OBJECT_DDL_RE.test(statement) && !ROUTINE_DDL_HEADER_RE.test(statement) && !CREATE_INDEX_HEADER.test(statement)) continue;
    if (isTemporaryObjectDdl(statement)) continue;
    hasDatabaseRefresh = true;
    const schema = schemaFromObjectDdl(statement) || activeSchema;
    if (schema) schemaTargets.add(schema);
  }

  if (!hasDatabaseRefresh) return { scope: "none" };
  if (schemaTargets.size === 1) return { scope: "database", schema: [...schemaTargets][0] };
  return { scope: "database" };
}
