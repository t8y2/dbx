import type { DatabaseType } from "@/types/database";
import { isSchemaAware, isSingleDatabase, supportsDatabaseSchemaQualifier } from "@/lib/database/databaseFeatureSupport";
import { resolveSqlDialectId } from "@/lib/sql/semantic/dialect";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { tokenIsIdentifier, tokenizeSqlSemantic, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
import { BACKSLASH_ESCAPE_STRING_DIALECTS } from "@/lib/sql/sqlStatementRanges";

export type SqlMetadataRefreshScope = "none" | "connection" | "database";
export type SqlMetadataRefreshTarget = { scope: "none" } | { scope: "connection" } | { scope: "database"; database?: string; schema?: string };

export interface SqlMetadataRefreshContext {
  /** Effective database type of the connection (JDBC dialects resolved). */
  databaseType?: DatabaseType;
  /** Active database of the tab/batch when the DDL ran. */
  database?: string;
  /** Active schema of the tab/batch when the DDL ran. */
  schema?: string;
}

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

export function sqlMetadataRefreshScope(sql: string, context?: string | SqlMetadataRefreshContext): SqlMetadataRefreshScope {
  return sqlMetadataRefreshTarget(sql, context).scope;
}

const SQLSERVER_TEMP_TARGET_RE = /\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(##?[A-Za-z_][\w$#]*)/iy;

interface ProtectedSqlServerTempTargets {
  sql: string;
  starts: Set<number>;
}

/**
 * Rewrite SQL Server `#temp` / `##global` target names to identifier-safe
 * characters (same length so token spans stay aligned) before tokenization.
 * MySQL-family tokenization would otherwise read the `#` as a line comment
 * and swallow the rest of the batch.
 */
function protectSqlServerTempTargets(sql: string, backslashEscape: boolean, hashComments: boolean, dashCommentRequiresWhitespace: boolean): ProtectedSqlServerTempTargets {
  const starts = new Set<number>();
  let protectedSql = "";
  let index = 0;
  let quoteClose = "";
  let inLineComment = false;
  let inBlockComment = false;
  while (index < sql.length) {
    const ch = sql[index]!;
    const next = sql[index + 1];
    if (inLineComment) {
      protectedSql += ch;
      index += 1;
      if (ch === "\n" || ch === "\r") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      protectedSql += ch;
      index += 1;
      if (ch === "*" && next === "/") {
        protectedSql += "/";
        index += 1;
        inBlockComment = false;
      }
      continue;
    }
    if (quoteClose) {
      protectedSql += ch;
      index += 1;
      if (backslashEscape && ch === "\\" && (quoteClose === "'" || quoteClose === '"') && next !== undefined) {
        protectedSql += next;
        index += 1;
        continue;
      }
      if (ch === quoteClose) {
        if (quoteClose !== "]" && next === quoteClose) {
          protectedSql += next;
          index += 1;
          continue;
        }
        quoteClose = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quoteClose = ch;
      protectedSql += ch;
      index += 1;
      continue;
    }
    if (ch === "[") {
      quoteClose = "]";
      protectedSql += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      protectedSql += "/*";
      index += 2;
      inBlockComment = true;
      continue;
    }
    const isDashComment = ch === "-" && next === "-" && (!dashCommentRequiresWhitespace || index + 2 >= sql.length || /\s/.test(sql[index + 2] ?? ""));
    if (isDashComment || (hashComments && ch === "#")) {
      protectedSql += ch;
      index += 1;
      inLineComment = true;
      continue;
    }
    if (ch === "c" || ch === "C" || ch === "a" || ch === "A" || ch === "d" || ch === "D") {
      SQLSERVER_TEMP_TARGET_RE.lastIndex = index;
      const tempTarget = SQLSERVER_TEMP_TARGET_RE.exec(sql);
      if (tempTarget?.[1]) {
        const hashes = tempTarget[1];
        const targetStart = tempTarget.index + tempTarget[0].length - hashes.length;
        starts.add(targetStart);
        const matchEnd = tempTarget.index + tempTarget[0].length;
        protectedSql += sql.slice(index, targetStart);
        protectedSql += hashes.replaceAll("#", "_");
        index = matchEnd;
        continue;
      }
    }
    protectedSql += ch;
    index += 1;
  }
  return { sql: protectedSql, starts };
}

type QualifierRole = "schema" | "database" | "database-schema";

/**
 * Which SQL namespace a qualified object name addresses for this engine.
 * Mirrors the editor completion rules: non-schema-aware multi-database engines
 * (MySQL family, Doris, SQLite, ...) use `database.table`; PostgreSQL/Oracle
 * use `schema.table`; SQL Server/Snowflake use `database.schema.table`.
 */
function qualifierRole(databaseType?: DatabaseType): QualifierRole {
  if (!databaseType) return "schema";
  if (supportsDatabaseSchemaQualifier(databaseType)) return "database-schema";
  if (!isSchemaAware(databaseType) && !isSingleDatabase(databaseType)) return "database";
  return "schema";
}

type ObjectKind = "table" | "view" | "sequence" | "procedure" | "function" | "trigger" | "type" | "index";

const OBJECT_KINDS: Record<string, ObjectKind> = {
  table: "table",
  view: "view",
  sequence: "sequence",
  procedure: "procedure",
  proc: "procedure",
  function: "function",
  trigger: "trigger",
  type: "type",
  index: "index",
};

const INDEX_LEADING_WORDS = new Set(["unique", "fulltext", "spatial", "bitmap", "clustered", "nonclustered", "xml", "columnstore"]);
const TEMPORARY_OBJECT_KINDS = new Set<ObjectKind>(["table", "view", "index"]);
const DDL_VERBS = new Set(["create", "alter", "drop", "rename", "recreate"]);
const STATEMENT_START_KEYWORDS = new Set([
  "select",
  "insert",
  "replace",
  "update",
  "delete",
  "merge",
  "create",
  "alter",
  "drop",
  "rename",
  "recreate",
  "truncate",
  "use",
  "go",
  "set",
  "declare",
  "if",
  "begin",
  "end",
  "print",
  "exec",
  "execute",
  "call",
  "grant",
  "revoke",
  "deny",
  "with",
  "values",
  "return",
  "commit",
  "rollback",
  "save",
  "waitfor",
  "raiserror",
  "throw",
  "open",
  "close",
  "fetch",
  "deallocate",
  "prepare",
  "show",
  "desc",
  "describe",
  "explain",
  "analyze",
  "optimize",
  "lock",
  "unlock",
  "start",
  "stop",
  "reset",
  "purge",
  "flush",
  "do",
  "handler",
  "kill",
  "load",
  "copy",
  "vacuum",
  "cluster",
  "comment",
  "pragma",
  "dbcc",
  "backup",
  "restore",
  "checkpoint",
  "reconfigure",
  "shutdown",
  "setuser",
  "while",
  "break",
  "continue",
  "goto",
  "enable",
  "disable",
  "bulk",
]);
const NON_DATABASE_USE_KEYWORDS = new Set([
  "from",
  "where",
  "group",
  "order",
  "having",
  "limit",
  "join",
  "inner",
  "left",
  "right",
  "cross",
  "outer",
  "on",
  "using",
  "as",
  "and",
  "or",
  "not",
  "in",
  "is",
  "null",
  "like",
  "between",
  "case",
  "when",
  "then",
  "else",
  "end",
  "union",
  "intersect",
  "except",
  "all",
  "distinct",
  "values",
  "set",
  "into",
  "by",
  "asc",
  "desc",
  "select",
  "insert",
  "update",
  "delete",
]);
// Dialects that accept `USE DATABASE x` / `USE SCHEMA x` prefixes. Elsewhere
// (MySQL, SQL Server, ...) `USE` takes a bare database identifier.
const USE_PREFIX_DIALECTS = new Set(["snowflake", "generic", "hive", "spark"]);
// Snowflake's other USE targets switch session context, not the database.
const SNOWFLAKE_NON_DATABASE_USE_TARGETS = new Set(["warehouse", "role", "secondary", "catalog", "integration"]);
// Tokens that start a new statement after a semicolon-less ALTER TABLE.
const ALTER_TABLE_NEXT_STATEMENT_KEYWORDS = new Set(["select", "insert", "update", "delete", "merge", "truncate", "exec", "execute", "call", "grant", "revoke", "deny", "begin", "commit", "rollback", "print", "show", "explain", "describe", "analyze", "create"]);
const INDEX_ON_SEARCH_BOUNDARY_KEYWORDS = new Set([
  "select",
  "insert",
  "update",
  "delete",
  "merge",
  "alter",
  "create",
  "drop",
  "rename",
  "recreate",
  "truncate",
  "use",
  "go",
  "set",
  "declare",
  "begin",
  "print",
  "exec",
  "execute",
  "call",
  "grant",
  "revoke",
  "deny",
  "with",
  "values",
  "return",
  "commit",
  "rollback",
  "show",
  "explain",
  "analyze",
]);

function isKeyword(token: SqlSemanticToken | undefined, keyword: string): boolean {
  return token?.kind === "word" && token.normalized === keyword;
}

/** Locate a CREATE [UNIQUE|FULLTEXT|...] INDEX header so `XML SCHEMA` etc. stay unclassified. */
function createIndexTokenPosition(tokens: SqlSemanticToken[], start: number): number | undefined {
  let position = start;
  while (position < tokens.length) {
    const token = tokens[position];
    if (token?.kind !== "word") return undefined;
    if (token.normalized === "index") return position;
    if (token.normalized === "primary" && isKeyword(tokens[position + 1], "xml")) {
      position += 2;
      continue;
    }
    if (INDEX_LEADING_WORDS.has(token.normalized)) {
      position += 1;
      continue;
    }
    return undefined;
  }
  return undefined;
}

interface DdlHeader {
  classification: "database" | "schema" | "object";
  verb: string;
  objectKind?: ObjectKind;
  temporary: boolean;
  afterHeaderIndex: number;
}

function skipDefinerAccount(tokens: SqlSemanticToken[], index: number): number {
  let position = index;
  if (tokens[position]?.text === "=") position += 1;
  if (position >= tokens.length) return position;
  position += 1;
  if (tokens[position]?.text === "(") {
    position += 1;
    while (position < tokens.length && tokens[position]?.text !== ")") position += 1;
    if (tokens[position]?.text === ")") position += 1;
  }
  if (tokens[position]?.text === "@") {
    position += 1;
    if (position < tokens.length) position += 1;
  }
  return position;
}

function parseDdlHeader(tokens: SqlSemanticToken[], start: number): DdlHeader | undefined {
  const verbToken = tokens[start];
  if (verbToken?.kind !== "word" || !DDL_VERBS.has(verbToken.normalized)) return undefined;
  const verb = verbToken.normalized;
  let position = start + 1;
  let tempModifier = false;
  while (position < tokens.length) {
    const token = tokens[position]!;
    if (token.kind !== "word") break;
    const word = token.normalized;
    if (word === "or" && (isKeyword(tokens[position + 1], "replace") || isKeyword(tokens[position + 1], "alter"))) {
      position += 2;
      continue;
    }
    if (word === "editionable" || word === "noneditionable" || word === "force" || word === "transient" || word === "volatile") {
      position += 1;
      continue;
    }
    if (word === "definer" && verb === "create") {
      position = skipDefinerAccount(tokens, position + 1);
      continue;
    }
    if ((word === "global" || word === "local") && (isKeyword(tokens[position + 1], "temp") || isKeyword(tokens[position + 1], "temporary"))) {
      position += 1;
      continue;
    }
    if (word === "temp" || word === "temporary") {
      tempModifier = true;
      position += 1;
      continue;
    }
    if (word === "materialized" && isKeyword(tokens[position + 1], "view")) {
      position += 1;
      continue;
    }
    break;
  }
  const indexPosition = createIndexTokenPosition(tokens, position);
  if (indexPosition !== undefined) {
    return {
      classification: "object",
      verb,
      objectKind: "index",
      temporary: tempModifier,
      afterHeaderIndex: indexPosition + 1,
    };
  }
  const kindToken = tokens[position];
  if (kindToken?.kind !== "word") return undefined;
  const kindWord = kindToken.normalized;
  if (kindWord === "database" || kindWord === "schema") {
    return { classification: kindWord, verb, temporary: false, afterHeaderIndex: position + 1 };
  }
  const objectKind = OBJECT_KINDS[kindWord];
  if (!objectKind) return undefined;
  if (verb === "recreate" && objectKind !== "procedure" && objectKind !== "function") return undefined;
  return {
    classification: "object",
    verb,
    objectKind,
    temporary: tempModifier && TEMPORARY_OBJECT_KINDS.has(objectKind),
    afterHeaderIndex: position + 1,
  };
}

function skipIfExistsClause(tokens: SqlSemanticToken[], index: number): number {
  let position = index;
  if (!isKeyword(tokens[position], "if")) return position;
  position += 1;
  if (isKeyword(tokens[position], "not")) position += 1;
  if (isKeyword(tokens[position], "exists")) position += 1;
  return position;
}

interface QualifiedNameRead {
  parts: string[];
  nextIndex: number;
  firstToken: SqlSemanticToken;
}

function readQualifiedNameAt(tokens: SqlSemanticToken[], start: number): QualifiedNameRead | undefined {
  const first = tokens[start];
  if (!tokenIsIdentifier(first)) return undefined;
  const parts = [unquoteSqlSemanticIdentifier(first)];
  let position = start + 1;
  while (tokens[position]?.text === ".") {
    const next = tokens[position + 1];
    if (!tokenIsIdentifier(next)) break;
    parts.push(unquoteSqlSemanticIdentifier(next));
    position += 2;
  }
  return { parts, nextIndex: position, firstToken: first };
}

function isSqlServerTemporaryTargetToken(token: SqlSemanticToken | undefined, temporaryStarts: ReadonlySet<number>): boolean {
  if (!token) return false;
  if (token.kind === "word" && token.text.startsWith("#")) return true;
  if (token.kind === "quoted_identifier" && token.quote === "[" && unquoteSqlSemanticIdentifier(token).startsWith("#")) return true;
  return temporaryStarts.has(token.span.start);
}

interface ExtractedTarget {
  parts: string[];
  firstToken: SqlSemanticToken;
}

interface DdlHeaderTargets {
  targets: ExtractedTarget[];
  nextIndex: number;
}

function lineBreakBetween(sql: string, from: number, to: number): boolean {
  for (let index = from; index < to; index++) {
    const ch = sql[index];
    if (ch === "\n" || ch === "\r") return true;
  }
  return false;
}

/** True when the token begins a new line/batch statement after `;` or a line break, ignoring filtered comments. */
function isStatementBoundaryBefore(tokens: SqlSemanticToken[], index: number, sql: string): boolean {
  if (index === 0) return true;
  const previous = tokens[index - 1]!;
  if (previous.text === ";") return true;
  return lineBreakBetween(sql, previous.span.end, tokens[index]!.span.start);
}

function extractObjectListTargets(tokens: SqlSemanticToken[], start: number): DdlHeaderTargets {
  const targets: ExtractedTarget[] = [];
  let position = start;
  while (position < tokens.length) {
    const name = readQualifiedNameAt(tokens, position);
    if (!name) break;
    targets.push({ parts: name.parts, firstToken: name.firstToken });
    position = name.nextIndex;
    if (tokens[position]?.text !== ",") break;
    position += 1;
  }
  return { targets, nextIndex: Math.max(start, position) };
}

function extractRenameTableTargets(tokens: SqlSemanticToken[], start: number): DdlHeaderTargets {
  const targets: ExtractedTarget[] = [];
  let position = start;
  while (position < tokens.length) {
    const source = readQualifiedNameAt(tokens, position);
    if (!source) break;
    targets.push({ parts: source.parts, firstToken: source.firstToken });
    position = source.nextIndex;
    if (isKeyword(tokens[position], "to") || isKeyword(tokens[position], "as")) {
      const destination = readQualifiedNameAt(tokens, position + 1);
      if (destination) {
        targets.push({ parts: destination.parts, firstToken: destination.firstToken });
        position = destination.nextIndex;
      } else {
        position += 1;
      }
    }
    if (tokens[position]?.text !== ",") break;
    position += 1;
  }
  return { targets, nextIndex: Math.max(start, position) };
}

function findAlterTableRenameTarget(tokens: SqlSemanticToken[], start: number, end: number): QualifiedNameRead | undefined {
  for (let position = start; position < end; position++) {
    const token = tokens[position]!;
    if (!isKeyword(token, "rename")) continue;
    // Require RENAME to be an alter_option leader, not an identifier/column name.
    if (position !== start && tokens[position - 1]?.text !== ",") continue;
    const next = tokens[position + 1];
    if (next?.kind === "word" && (next.normalized === "column" || next.normalized === "index" || next.normalized === "key" || next.normalized === "constraint" || next.normalized === "partition")) continue;
    let targetStart = position + 1;
    if (isKeyword(tokens[targetStart], "to") || isKeyword(tokens[targetStart], "as")) targetStart += 1;
    const target = readQualifiedNameAt(tokens, targetStart);
    if (target) return target;
  }
  return undefined;
}

function findIndexOnToken(tokens: SqlSemanticToken[], start: number): number {
  for (let position = start; position < tokens.length; position++) {
    const token = tokens[position]!;
    if (token.text === ";" || token.text === ",") return -1;
    if (token.kind !== "word") continue;
    if (token.normalized === "on") return position;
    if (INDEX_ON_SEARCH_BOUNDARY_KEYWORDS.has(token.normalized)) return -1;
  }
  return -1;
}

/** End (exclusive) of an ALTER TABLE statement, including comma-separated alter_options. */
function findAlterTableStatementEnd(tokens: SqlSemanticToken[], start: number, sql: string, dialectId: string): number {
  for (let position = start; position < tokens.length; position++) {
    const token = tokens[position]!;
    if (token.text === ";") return position;
    const header = parseDdlHeader(tokens, position);
    if (header) {
      if (header.objectKind !== "index") return position;
      // CREATE INDEX can never be an ALTER TABLE alter_option; DROP/ALTER INDEX
      // with an ON <table> clause are standalone statements (SQL Server), while
      // MySQL's DROP INDEX / ALTER INDEX alter-options have no ON.
      if (header.verb === "create") return position;
      if ((header.verb === "drop" || header.verb === "alter") && findIndexOnToken(tokens, header.afterHeaderIndex) >= 0) return position;
      continue;
    }
    if (!isStatementBoundaryBefore(tokens, position, sql)) continue;
    if (isKeyword(token, "use") && parseUseStatementAt(tokens, position, sql, dialectId)) return position;
    if (token.kind === "word" && ALTER_TABLE_NEXT_STATEMENT_KEYWORDS.has(token.normalized)) return position;
  }
  return tokens.length;
}

function extractIndexTargets(tokens: SqlSemanticToken[], header: DdlHeader, role: QualifierRole, dialectId: string): DdlHeaderTargets {
  const on = findIndexOnToken(tokens, header.afterHeaderIndex);
  if (on >= 0) {
    let position = on + 1;
    if (isKeyword(tokens[position], "only")) position += 1;
    const target = readQualifiedNameAt(tokens, position);
    if (target) {
      const parts = [target.parts];
      if (header.verb === "create" && dialectId === "sqlite" && target.parts.length === 1) {
        // SQLite puts the optional schema on the index name, never on its table.
        const nameStart = skipIfExistsClause(tokens, header.afterHeaderIndex);
        if (tokens[nameStart + 1]?.text === "." && tokenIsIdentifier(tokens[nameStart])) parts[0] = [unquoteSqlSemanticIdentifier(tokens[nameStart]), ...target.parts];
      }
      return { targets: [{ parts: parts[0]!, firstToken: target.firstToken }], nextIndex: target.nextIndex };
    }
  }
  if (header.verb === "create") return { targets: [], nextIndex: header.afterHeaderIndex };
  // Schema-qualified engines name the index's namespace directly (DROP INDEX schema.idx).
  if (role === "schema" || header.verb === "alter" || header.verb === "rename") {
    let nameStart = header.afterHeaderIndex;
    if (isKeyword(tokens[nameStart], "concurrently")) nameStart += 1;
    nameStart = skipIfExistsClause(tokens, nameStart);
    if (isKeyword(tokens[nameStart], "concurrently")) nameStart += 1;
    const name = readQualifiedNameAt(tokens, nameStart);
    if (name) return { targets: [{ parts: name.parts, firstToken: name.firstToken }], nextIndex: name.nextIndex };
  }
  return { targets: [], nextIndex: header.afterHeaderIndex };
}

function extractDdlHeaderTargets(tokens: SqlSemanticToken[], header: DdlHeader, role: QualifierRole, dialectId: string, sql: string): DdlHeaderTargets {
  if (header.objectKind === "index") return extractIndexTargets(tokens, header, role, dialectId);
  const start = skipIfExistsClause(tokens, header.afterHeaderIndex);
  if (header.verb === "rename" && header.objectKind === "table") return extractRenameTableTargets(tokens, start);
  if (header.verb === "drop" && (header.objectKind === "table" || header.objectKind === "view")) return extractObjectListTargets(tokens, start);
  if (header.verb === "alter" && header.objectKind === "table") {
    const statementEnd = findAlterTableStatementEnd(tokens, header.afterHeaderIndex, sql, dialectId);
    let targetStart = start;
    if (isKeyword(tokens[targetStart], "only")) targetStart += 1;
    const primary = readQualifiedNameAt(tokens, targetStart);
    const targets: ExtractedTarget[] = [];
    let nextIndex = targetStart;
    if (primary) {
      targets.push({ parts: primary.parts, firstToken: primary.firstToken });
      nextIndex = primary.nextIndex;
    }
    const rename = findAlterTableRenameTarget(tokens, primary ? nextIndex : targetStart, statementEnd);
    if (rename) {
      targets.push({ parts: rename.parts, firstToken: rename.firstToken });
      nextIndex = Math.max(nextIndex, rename.nextIndex);
    }
    return { targets, nextIndex: Math.max(header.afterHeaderIndex, statementEnd, nextIndex) };
  }
  const targets: ExtractedTarget[] = [];
  const primary = readQualifiedNameAt(tokens, start);
  if (primary) targets.push({ parts: primary.parts, firstToken: primary.firstToken });
  return { targets, nextIndex: Math.max(header.afterHeaderIndex, primary ? primary.nextIndex : start) };
}

interface ParsedUse {
  database?: string;
  schema?: string;
  nextIndex: number;
}

/**
 * Parse `USE db` / `USE DATABASE db` / `USE SCHEMA [db.]schema`. T-SQL batches do
 * not require semicolons, so a USE is only accepted when it is a statement
 * boundary (after `;`, at the start, or at the start of a line after comments)
 * and the token that follows the target starts another statement (or ends the
 * batch).
 */
function parseUseStatementAt(tokens: SqlSemanticToken[], index: number, sql: string, dialectId: string): ParsedUse | undefined {
  if (!isKeyword(tokens[index], "use")) return undefined;
  const next = tokens[index + 1];
  if (!next) return undefined;
  let database: string | undefined;
  let schema: string | undefined;
  let nextIndex = index + 1;
  if (USE_PREFIX_DIALECTS.has(dialectId) && isKeyword(next, "database")) {
    const parsed = readQualifiedNameAt(tokens, index + 2);
    if (!parsed || parsed.parts.length !== 1) return undefined;
    database = parsed.parts[0];
    nextIndex = parsed.nextIndex;
  } else if (USE_PREFIX_DIALECTS.has(dialectId) && isKeyword(next, "schema")) {
    const parsed = readQualifiedNameAt(tokens, index + 2);
    if (!parsed) return undefined;
    if (parsed.parts.length === 1) schema = parsed.parts[0];
    else {
      database = parsed.parts[parsed.parts.length - 2];
      schema = parsed.parts[parsed.parts.length - 1];
    }
    nextIndex = parsed.nextIndex;
  } else if (tokenIsIdentifier(next)) {
    if (dialectId === "snowflake" && next.kind === "word" && SNOWFLAKE_NON_DATABASE_USE_TARGETS.has(next.normalized)) return undefined;
    if (next.kind === "word" && NON_DATABASE_USE_KEYWORDS.has(next.normalized)) return undefined;
    database = unquoteSqlSemanticIdentifier(next);
    nextIndex += 1;
  } else {
    return undefined;
  }
  const atStatementBoundary = isStatementBoundaryBefore(tokens, index, sql);
  const after = tokens[nextIndex];
  const afterContinuesClause = after?.kind === "word" && NON_DATABASE_USE_KEYWORDS.has(after.normalized);
  if (atStatementBoundary) {
    // At a clear statement boundary a USE terminates after its database name;
    // any following non-clause word starts the next statement (T-SQL allows
    // semicolon-less batches and has many statement leaders beyond our list).
    const nextTsqlStatement = dialectId === "sqlserver" && after?.kind === "word" && STATEMENT_START_KEYWORDS.has(after.normalized) && isStatementBoundaryBefore(tokens, nextIndex, sql);
    if (after && after.text !== ";" && !nextTsqlStatement && !(after.kind === "word" && !afterContinuesClause)) return undefined;
  } else {
    // Same-line semicolon-less T-SQL: only trust a USE whose target is followed
    // by a clear statement leader (ALTER, USE, DBCC, ...).
    const afterStartsStatement = after?.kind === "word" && !afterContinuesClause && STATEMENT_START_KEYWORDS.has(after.normalized);
    if (!afterStartsStatement) return undefined;
  }
  return { ...(database !== undefined ? { database } : {}), ...(schema !== undefined ? { schema } : {}), nextIndex };
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

interface RefreshNamespace {
  database?: string;
  schema?: string;
}

function namespaceKey(namespace: RefreshNamespace): string {
  return JSON.stringify([namespace.database ?? null, namespace.schema ?? null]);
}

function activeNamespace(role: QualifierRole, database: string | undefined, schema: string | undefined): RefreshNamespace {
  if (role === "database") {
    // MySQL-family engines store the selected database in the tab's database
    // field; older/restored tabs may still carry it in the schema field.
    const resolvedDatabase = database ?? schema;
    return resolvedDatabase ? { database: resolvedDatabase } : {};
  }
  return {
    ...(database ? { database } : {}),
    ...(schema ? { schema } : {}),
  };
}

function resolveQualifiedNamespace(parts: string[], role: QualifierRole, active: RefreshNamespace): RefreshNamespace {
  const qualifier = parts.slice(0, -1);
  if (qualifier.length === 0) return active;
  if (role === "database") {
    // MySQL-family: only the segment immediately before the table is the
    // database (3-part catalog.database.table names ignore the catalog here).
    return { database: qualifier[qualifier.length - 1] };
  }
  if (role === "database-schema") {
    if (qualifier.length >= 2) {
      return { database: qualifier[qualifier.length - 2], schema: qualifier[qualifier.length - 1] };
    }
    return { ...(active.database ? { database: active.database } : {}), schema: qualifier[qualifier.length - 1] };
  }
  // Schema-qualified engines keep the active database and target the last
  // qualifier segment as the schema.
  return { ...(active.database ? { database: active.database } : {}), schema: qualifier[qualifier.length - 1] };
}

function distinctNonEmpty(values: Array<string | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

function namespaceTarget(database: string | undefined, schema: string | undefined): SqlMetadataRefreshTarget {
  return {
    scope: "database",
    ...(database ? { database } : {}),
    ...(schema ? { schema } : {}),
  };
}

export function sqlMetadataRefreshTarget(sql: string, context?: string | SqlMetadataRefreshContext): SqlMetadataRefreshTarget {
  // Accept the old `(sql, activeSchema)` form so stored callers/tests keep
  // their schema semantics while engine-aware callers pass full context.
  const options: SqlMetadataRefreshContext = typeof context === "string" ? { schema: context } : (context ?? {});
  const role = qualifierRole(options.databaseType);
  const backslashEscape = !!options.databaseType && BACKSLASH_ESCAPE_STRING_DIALECTS.has(options.databaseType);
  const dialectId = resolveSqlDialectId({ databaseType: options.databaseType });
  // Legacy callers (no dialect) parsed `[name]` as SQL Server did while still
  // honoring MySQL `#` comments.
  const squareBracketsAsDelimiters = !!options.databaseType && dialectId !== "sqlserver" && dialectId !== "sqlite";
  const hashComments = dialectId === "mysql" || dialectId === "doris";
  // Legacy callers without a dialect still expect SQL Server `#temp` targets
  // to be ignored while MySQL `#` comments stay comments. Typed callers let
  // the dialect tokenizer handle `#` identifiers; only legacy needs the
  // pre-tokenization rewrite because the default tokenizer reads `#` as a
  // MySQL comment.
  const protectedSql = options.databaseType === undefined ? protectSqlServerTempTargets(sql, backslashEscape, hashComments, hashComments) : { sql, starts: new Set<number>() };
  const tokens = tokenizeSqlSemantic(protectedSql.sql, dialectId, {
    mysqlBackslashEscape: backslashEscape,
    mysqlDashCommentRequiresWhitespace: hashComments,
    squareBracketsAsDelimiters,
  }).filter((token) => token.depth === 0 && token.kind !== "comment");

  let activeDatabase = nonEmpty(options.database);
  let activeSchema = nonEmpty(options.schema);
  const targets = new Map<string, RefreshNamespace>();
  let hasDatabaseRefresh = false;
  let refreshWholeDatabase = false;
  const active = () => activeNamespace(role, activeDatabase, activeSchema);
  const addNamespace = (parts?: string[]) => {
    const namespace = parts ? resolveQualifiedNamespace(parts, role, active()) : active();
    targets.set(namespaceKey(namespace), namespace);
  };

  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (isKeyword(token, "use")) {
      const useTarget = parseUseStatementAt(tokens, index, sql, dialectId);
      if (useTarget) {
        if (useTarget.database !== undefined) {
          // A new database invalidates the tab's schema selection: schemas
          // belong to the previous database and must not leak into the target.
          if (useTarget.database !== activeDatabase) activeSchema = undefined;
          activeDatabase = useTarget.database;
        }
        if (useTarget.schema !== undefined) activeSchema = useTarget.schema;
        index = useTarget.nextIndex - 1;
        continue;
      }
    }
    const header = parseDdlHeader(tokens, index);
    if (!header) continue;
    if (header.classification === "database") return { scope: "connection" };
    if (header.classification === "schema") {
      if (role === "database") return { scope: "connection" };
      hasDatabaseRefresh = true;
      refreshWholeDatabase = true;
      // Capture the database active at this point; later USE statements must
      // not retarget a schema change that already happened.
      addNamespace();
      index = header.afterHeaderIndex - 1;
      continue;
    }
    if (header.temporary) {
      index = header.afterHeaderIndex - 1;
      continue;
    }
    const extraction = extractDdlHeaderTargets(tokens, header, role, dialectId, sql);
    if (extraction.targets.length === 0) {
      // Conservative fallback for DDL whose syntax we could not parse.
      hasDatabaseRefresh = true;
      addNamespace();
      index = Math.max(index, extraction.nextIndex - 1);
      continue;
    }
    const persistentTargets = extraction.targets.filter((target) => {
      if (header.objectKind !== "table" || !["create", "alter", "drop"].includes(header.verb)) return true;
      return !isSqlServerTemporaryTargetToken(target.firstToken, protectedSql.starts);
    });
    if (persistentTargets.length === 0) {
      index = Math.max(index, extraction.nextIndex - 1);
      continue;
    }
    hasDatabaseRefresh = true;
    for (const target of persistentTargets) addNamespace(target.parts);
    index = Math.max(index, extraction.nextIndex - 1);
  }

  if (!hasDatabaseRefresh) return { scope: "none" };

  const namespaces = [...targets.values()];
  const databases = distinctNonEmpty(namespaces.map((namespace) => namespace.database));
  const hasDatabaseLessTarget = namespaces.some((namespace) => !namespace.database);

  if (refreshWholeDatabase) {
    if (databases.length > 1 || (databases.length > 0 && hasDatabaseLessTarget)) return { scope: "connection" };
    return namespaceTarget(databases[0] ?? activeDatabase, undefined);
  }

  // DDL touching several databases cannot be expressed as one database
  // refresh; fall back to conservative connection-wide invalidation.
  if (databases.length > 1 || (databases.length > 0 && hasDatabaseLessTarget)) return { scope: "connection" };

  const schemas = distinctNonEmpty(namespaces.map((namespace) => namespace.schema));
  // An unqualified target in the same database covers every schema; never
  // narrow the refresh to the schemas that happened to be explicit.
  const hasSchemaLessTarget = namespaces.some((namespace) => namespace.schema === undefined);
  if (schemas.length === 1 && !hasSchemaLessTarget) return namespaceTarget(databases[0], schemas[0]);
  return namespaceTarget(databases[0], undefined);
}

const OBJECT_DDL_RE = /\b(CREATE|ALTER|DROP|RENAME)\s+(OR\s+REPLACE\s+)?(((GLOBAL|LOCAL)\s+)?TEMP(ORARY)?\s+)?(MATERIALIZED\s+)?(TABLE|VIEW|INDEX|SEQUENCE|PROCEDURE|FUNCTION|TRIGGER|TYPE)\b/i;
const EXPLICIT_TEMP_OBJECT_DDL_RE = /\b(?:CREATE|ALTER|DROP|RENAME)\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+(?:TABLE|VIEW|INDEX)\b/i;
const SQLSERVER_TEMP_TABLE_DDL_RE = /\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:\[##?[^\]]+\]|##?[A-Za-z_][\w$#]*)/i;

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

function splitSqlMetadataStatements(sql: string): string[] {
  return stripSqlMetadataComments(sql)
    .split(";")
    .map((stmt) => stmt.trim())
    .filter(Boolean);
}

function tableNameFromDdlStatement(statement: string): string | undefined {
  const parts = tableNamePartsFromDdlStatement(statement);
  return parts?.[parts.length - 1];
}

function tableNamePartsFromDdlStatement(statement: string): string[] | undefined {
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
    if (tokens[index]?.text !== ".") return parts;
    index++;
  }
  return undefined;
}

function isTemporaryObjectDdl(statement: string): boolean {
  return EXPLICIT_TEMP_OBJECT_DDL_RE.test(statement) || SQLSERVER_TEMP_TABLE_DDL_RE.test(statement);
}

/** Temp-table creates and drops in statement order; a plain `DROP TABLE` counts only when unqualified or temp-schema qualified. */
export function sqlTemporaryTableDdlChanges(sql: string): Array<{ name: string; action: "create" | "drop" }> {
  const changes: Array<{ name: string; action: "create" | "drop" }> = [];
  for (const statement of splitSqlMetadataStatements(sql)) {
    const parts = tableNamePartsFromDdlStatement(statement);
    const name = parts?.[parts.length - 1];
    if (!parts || !name) continue;
    const drop = /^\s*drop\b/i.test(statement);
    if (isTemporaryObjectDdl(statement)) {
      changes.push({ name, action: drop ? "drop" : "create" });
      continue;
    }
    const qualifier = parts.length > 1 ? parts[parts.length - 2]! : undefined;
    if (drop && /^\s*drop\s+table\b/i.test(statement) && (!qualifier || /^(?:temp|pg_temp(?:_\d+)?)$/i.test(qualifier))) changes.push({ name, action: "drop" });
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
