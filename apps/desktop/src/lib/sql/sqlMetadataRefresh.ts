import type { DatabaseType } from "@/types/database";
import { isSchemaAware, isSingleDatabase, supportsDatabaseSchemaQualifier } from "@/lib/database/databaseFeatureSupport";
import { tokenizeSqlSemantic, tokenIsIdentifier, unquoteSqlSemanticIdentifier } from "@/lib/sql/semantic/tokens";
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

const DATABASE_DDL_RE = /\b(CREATE|DROP)\s+DATABASE\b/i;
const SCHEMA_DDL_RE = /\b(CREATE|DROP)\s+SCHEMA\b/i;
const OBJECT_DDL_RE = /\b(CREATE|ALTER|DROP|RENAME)\s+(OR\s+REPLACE\s+)?(((GLOBAL|LOCAL)\s+)?TEMP(ORARY)?\s+)?(MATERIALIZED\s+)?(TABLE|VIEW|INDEX|SEQUENCE|PROCEDURE|FUNCTION|TRIGGER|TYPE)\b/i;
const MYSQL_DEFINER_ACCOUNT = "(?:`(?:``|[^`])*`|'(?:''|[^'])*'|\"(?:\"\"|[^\"])*\"|[^\\s@]+)";
const ROUTINE_DDL_HEADER_RE = new RegExp(`\\b(?:CREATE|ALTER|RECREATE)\\s+(?:(?:OR\\s+(?:REPLACE|ALTER)|EDITIONABLE|NONEDITIONABLE|FORCE)\\s+)*(?:DEFINER\\s*=\\s*(?:CURRENT_USER(?:\\(\\))?|${MYSQL_DEFINER_ACCOUNT}(?:\\s*@\\s*${MYSQL_DEFINER_ACCOUNT})?)\\s+)?(?:PROCEDURE|PROC|FUNCTION)\\b`, "i");
const EXPLICIT_TEMP_OBJECT_DDL_RE = /\b(?:CREATE|ALTER|DROP|RENAME)\s+(?:OR\s+REPLACE\s+)?(?:(?:GLOBAL|LOCAL)\s+)?TEMP(?:ORARY)?\s+(?:TABLE|VIEW|INDEX)\b/i;
const SQLSERVER_TEMP_TABLE_DDL_RE = /\b(?:CREATE|ALTER|DROP)\s+TABLE\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?(?:\[##?[^\]]+\]|##?[A-Za-z_][\w$#]*)/i;
// Identifier atoms accept doubled quote escapes so MySQL names like
// `` `a``b` `` or `db-2` parse without truncating at the first closing quote.
const IDENTIFIER_PATTERN = '(?:"(?:""|[^"])*"|`(?:``|[^`])*`|\\[[^\\]]+\\]|[A-Za-z_][\\w$]*)';
const QUALIFIED_IDENTIFIER_PATTERN = `${IDENTIFIER_PATTERN}(?:\\s*\\.\\s*${IDENTIFIER_PATTERN})*`;
const OBJECT_NAME_DDL_RE = new RegExp(`\\b(?:CREATE|ALTER|DROP|RENAME)\\s+(?:OR\\s+REPLACE\\s+)?(?:(?:(?:GLOBAL|LOCAL)\\s+)?TEMP(?:ORARY)?\\s+)?(?:MATERIALIZED\\s+)?(?:TABLE|VIEW|SEQUENCE|PROCEDURE|FUNCTION|TRIGGER|TYPE)\\s+(?:IF\\s+(?:NOT\\s+)?EXISTS\\s+)?(${QUALIFIED_IDENTIFIER_PATTERN})`, "i");
const CREATE_INDEX_HEADER = /^(?:CREATE)(?:\s+OR\s+REPLACE)?(?:\s+UNIQUE)?(?:\s+(?:FULLTEXT|SPATIAL|BITMAP|CLUSTERED|NONCLUSTERED|XML|(?:CLUSTERED\s+|NONCLUSTERED\s+)?COLUMNSTORE|PRIMARY\s+XML))?\s+INDEX\b/i;
const USE_DATABASE_RE = /^\s*USE\s+((?:"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]+\]|[A-Za-z_][\w$-]*))\s*$/i;
const LEADING_OBJECT_NAME_RE = new RegExp(`^\\s*(${QUALIFIED_IDENTIFIER_PATTERN})`);
const RENAME_TABLE_HEADER_RE = /^\s*RENAME\s+TABLE\s+(.*)$/is;
const RENAME_TABLE_PAIR_RE = new RegExp(`(${QUALIFIED_IDENTIFIER_PATTERN})\\s+TO\\s+(${QUALIFIED_IDENTIFIER_PATTERN})`, "i");
const RENAME_TO_OBJECT_RE = new RegExp(`\\bRENAME\\s+(?:TO\\s+)?(?!COLUMN\\b|INDEX\\b|KEY\\b|CONSTRAINT\\b|PARTITION\\b)(${QUALIFIED_IDENTIFIER_PATTERN})`, "i");
const DROP_TABLE_LIST_HEADER_RE = /^\s*DROP\s+(?:(?:TEMPORARY|TEMP)\s+)?(?:TABLE|VIEW)\s+(?:IF\s+EXISTS\s+)?(.*)$/is;
const IDENTIFIER_TOKEN_RE = new RegExp(IDENTIFIER_PATTERN, "g");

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

function stripSqlMetadataComments(sql: string, backslashEscape = false): string {
  const protectedSql = sql.replace(SQLSERVER_TEMP_TABLE_TOKEN_RE, (_match, prefix: string, openBracket: string, hashes: string, name: string, closeBracket: string) => {
    return `${prefix}${openBracket}${hashes.replaceAll("#", TEMP_HASH_PLACEHOLDER)}${name}${closeBracket}`;
  });
  let result = "";
  let quoteClose = "";
  let index = 0;
  while (index < protectedSql.length) {
    const ch = protectedSql[index]!;
    const next = protectedSql[index + 1];
    if (quoteClose) {
      result += ch;
      if (backslashEscape && ch === "\\" && (quoteClose === "'" || quoteClose === '"') && next !== undefined) {
        result += next;
        index += 2;
        continue;
      }
      if (ch === quoteClose) {
        if (quoteClose !== "]" && next === quoteClose) {
          result += next;
          index += 2;
          continue;
        }
        quoteClose = "";
      }
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quoteClose = ch;
      result += ch;
      index += 1;
      continue;
    }
    if (ch === "[") {
      quoteClose = "]";
      result += ch;
      index += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = protectedSql.indexOf("*/", index + 2);
      result += " ";
      index = close < 0 ? protectedSql.length : close + 2;
      continue;
    }
    if ((ch === "-" && next === "-") || ch === "#") {
      const newline = protectedSql.indexOf("\n", index);
      result += " ";
      index = newline < 0 ? protectedSql.length : newline;
      continue;
    }
    result += ch;
    index += 1;
  }
  return result.replaceAll(TEMP_HASH_PLACEHOLDER, "#");
}

export function sqlMetadataRefreshScope(sql: string, context?: string | SqlMetadataRefreshContext): SqlMetadataRefreshScope {
  return sqlMetadataRefreshTarget(sql, context).scope;
}

function splitSqlMetadataStatements(sql: string, backslashEscape = false): string[] {
  const cleaned = stripSqlMetadataComments(sql, backslashEscape);
  const statements: string[] = [];
  let start = 0;
  let quoteClose = "";
  for (let index = 0; index < cleaned.length; index++) {
    const ch = cleaned[index]!;
    if (quoteClose) {
      if (backslashEscape && ch === "\\" && (quoteClose === "'" || quoteClose === '"') && index + 1 < cleaned.length) {
        index += 1;
        continue;
      }
      if (ch === quoteClose) {
        if (quoteClose !== "]" && cleaned[index + 1] === quoteClose) {
          index += 1;
          continue;
        }
        quoteClose = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quoteClose = ch;
      continue;
    }
    if (ch === "[") {
      quoteClose = "]";
      continue;
    }
    if (ch === ";") {
      const statement = cleaned.slice(start, index).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
  }
  const last = cleaned.slice(start).trim();
  if (last) statements.push(last);
  return statements;
}

function splitSqlTopLevelList(input: string): string[] {
  const entries: string[] = [];
  let start = 0;
  let quoteClose = "";
  let depth = 0;
  for (let index = 0; index < input.length; index++) {
    const ch = input[index]!;
    if (quoteClose) {
      if (ch === quoteClose) {
        if (quoteClose !== "]" && input[index + 1] === quoteClose) {
          index += 1;
          continue;
        }
        quoteClose = "";
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quoteClose = ch;
      continue;
    }
    if (ch === "[") {
      quoteClose = "]";
      continue;
    }
    if (ch === "(") {
      depth += 1;
      continue;
    }
    if (ch === ")") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === "," && depth === 0) {
      const entry = input.slice(start, index).trim();
      if (entry) entries.push(entry);
      start = index + 1;
    }
  }
  const last = input.slice(start).trim();
  if (last) entries.push(last);
  return entries;
}

function unquoteIdentifier(identifier: string): string {
  const trimmed = identifier.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if (first === '"' && last === '"') return trimmed.slice(1, -1).replaceAll('""', '"');
    if (first === "`" && last === "`") return trimmed.slice(1, -1).replaceAll("``", "`");
    if (first === "[" && last === "]") return trimmed.slice(1, -1).replaceAll("]]", "]");
  }
  return trimmed;
}

function qualifiedNameParts(qualifiedName: string): string[] {
  const parts: string[] = [];
  IDENTIFIER_TOKEN_RE.lastIndex = 0;
  for (const match of qualifiedName.matchAll(IDENTIFIER_TOKEN_RE)) {
    const part = match[0].trim();
    if (part) parts.push(unquoteIdentifier(part));
  }
  return parts;
}

/**
 * Which SQL namespace a qualified object name addresses for this engine.
 * Mirrors the editor completion rules: non-schema-aware multi-database engines
 * (MySQL family, Doris, SQLite, ...) use `database.table`; PostgreSQL/Oracle
 * use `schema.table`; SQL Server/Snowflake use `database.schema.table`.
 */
type QualifierRole = "schema" | "database" | "database-schema";

function qualifierRole(databaseType?: DatabaseType): QualifierRole {
  if (!databaseType) return "schema";
  if (supportsDatabaseSchemaQualifier(databaseType)) return "database-schema";
  if (!isSchemaAware(databaseType) && !isSingleDatabase(databaseType)) return "database";
  return "schema";
}

function indexTableDialect(databaseType?: DatabaseType): string {
  // Legacy callers (no dialect) always parsed bracket identifiers as SQL Server did.
  if (!databaseType || databaseType === "sqlserver") return "sqlserver";
  if (databaseType === "sqlite") return "sqlite";
  return databaseType;
}

function maskSqlStringLiterals(sql: string, backslashEscape: boolean): string {
  let result = "";
  let inString = false;
  let quoteClose = "";
  for (let index = 0; index < sql.length; index++) {
    const ch = sql[index]!;
    if (inString) {
      if (backslashEscape && ch === "\\" && index + 1 < sql.length) {
        result += "  ";
        index += 1;
        continue;
      }
      if (ch === "'") {
        if (sql[index + 1] === "'") {
          result += "  ";
          index += 1;
          continue;
        }
        inString = false;
        result += ch;
        continue;
      }
      result += " ";
      continue;
    }
    if (quoteClose) {
      result += ch;
      if (ch === quoteClose) {
        if (quoteClose !== "]" && sql[index + 1] === quoteClose) {
          result += sql[index + 1];
          index += 1;
          continue;
        }
        quoteClose = "";
      }
      continue;
    }
    if (ch === "'") {
      inString = true;
      result += ch;
      continue;
    }
    if (ch === '"' || ch === "`") {
      quoteClose = ch;
      result += ch;
      continue;
    }
    if (ch === "[") {
      quoteClose = "]";
      result += ch;
      continue;
    }
    result += ch;
  }
  return result;
}

function additionalObjectTargetNames(statement: string, backslashEscape: boolean): string[] {
  const names: string[] = [];
  const renameTable = statement.match(RENAME_TABLE_HEADER_RE);
  if (renameTable?.[1]) {
    for (const entry of splitSqlTopLevelList(renameTable[1])) {
      const pair = entry.match(RENAME_TABLE_PAIR_RE);
      if (pair?.[1] && pair[2]) {
        names.push(pair[1], pair[2]);
      } else {
        const single = entry.match(LEADING_OBJECT_NAME_RE);
        if (single?.[1]) names.push(single[1]);
      }
    }
    return names;
  }
  const dropTable = statement.match(DROP_TABLE_LIST_HEADER_RE);
  if (dropTable?.[1]) {
    for (const entry of splitSqlTopLevelList(dropTable[1])) {
      const single = entry.match(LEADING_OBJECT_NAME_RE);
      if (single?.[1]) names.push(single[1]);
    }
    return names;
  }
  // ALTER TABLE ... RENAME [TO] new_name can target a second database in MySQL.
  // Mask string literals so COMMENT = 'rename to x.y' is not read as a target.
  const normalized = maskSqlStringLiterals(statement, backslashEscape).replace(ROUTINE_DDL_HEADER_RE, "CREATE PROCEDURE");
  const renameTo = normalized.match(RENAME_TO_OBJECT_RE);
  if (renameTo?.[1]) names.push(renameTo[1]);
  return names;
}

function objectTargetNames(statement: string, databaseType?: DatabaseType, backslashEscape = false): string[][] {
  // Normalize only the metadata classifier's header; executable SQL stays unchanged.
  const normalized = statement.replace(ROUTINE_DDL_HEADER_RE, "CREATE PROCEDURE");
  const indexTable = createIndexTable(statement, indexTableDialect(databaseType));
  if (indexTable && indexTable.length > 1) return [indexTable.map((part) => part.name)];
  const match = normalized.match(OBJECT_NAME_DDL_RE);
  const names: string[] = [];
  if (match?.[1]) names.push(match[1]);
  names.push(...additionalObjectTargetNames(statement, backslashEscape));
  const targets = new Map<string, string[]>();
  for (const name of names) {
    const parts = qualifiedNameParts(name);
    if (parts.length > 0) targets.set(JSON.stringify(parts), parts);
  }
  return [...targets.values()];
}

function isTemporaryObjectDdl(statement: string): boolean {
  return EXPLICIT_TEMP_OBJECT_DDL_RE.test(statement) || SQLSERVER_TEMP_TABLE_DDL_RE.test(statement);
}

function useDatabaseFromStatement(statement: string): string | undefined {
  const match = statement.match(USE_DATABASE_RE);
  return match?.[1] ? unquoteIdentifier(match[1]) : undefined;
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
  const statements = splitSqlMetadataStatements(sql, backslashEscape);
  if (statements.some((stmt) => DATABASE_DDL_RE.test(stmt))) return { scope: "connection" };

  const contextSchema = nonEmpty(options.schema);
  let activeDatabase = nonEmpty(options.database);
  const targets = new Map<string, RefreshNamespace>();
  let hasDatabaseRefresh = false;
  let refreshWholeDatabase = false;

  const active = () => activeNamespace(role, activeDatabase, contextSchema);

  for (const statement of statements) {
    if (role === "database") {
      const useDatabase = useDatabaseFromStatement(statement);
      if (useDatabase !== undefined) {
        activeDatabase = useDatabase;
        continue;
      }
    }
    if (SCHEMA_DDL_RE.test(statement)) {
      if (role === "database") return { scope: "connection" };
      hasDatabaseRefresh = true;
      refreshWholeDatabase = true;
      continue;
    }
    if (!OBJECT_DDL_RE.test(statement) && !ROUTINE_DDL_HEADER_RE.test(statement) && !CREATE_INDEX_HEADER.test(statement)) continue;
    if (isTemporaryObjectDdl(statement)) continue;
    hasDatabaseRefresh = true;
    const targetNames = objectTargetNames(statement, options.databaseType, backslashEscape);
    if (targetNames.length === 0) {
      const namespace = active();
      targets.set(namespaceKey(namespace), namespace);
      continue;
    }
    for (const parts of targetNames) {
      const namespace = resolveQualifiedNamespace(parts, role, active());
      targets.set(namespaceKey(namespace), namespace);
    }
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
  if (schemas.length === 1) return namespaceTarget(databases[0], schemas[0]);
  return namespaceTarget(databases[0], undefined);
}
