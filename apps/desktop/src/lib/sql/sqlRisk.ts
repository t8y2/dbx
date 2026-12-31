import { classifyElasticsearchRequestRisk, classifyElasticsearchSourceRisk, type ElasticsearchRequestRisk } from "@/lib/elasticsearch/elasticsearchRequestRisk";
import { classifySolrRequestRisk, classifySolrSourceRisk } from "@/lib/solr/solrRequestRisk";
import { classifyCouchDbRequestRisk, classifyCouchDbSourceRisk, type CouchDbRequestRisk } from "@/lib/couchdb/couchdbRequestRisk";
import { mongoAggregateWriteStage, splitMongoCommandRanges, type MongoCommand } from "@/lib/mongo/mongoShellCommand";
import { isCouchDbDatabaseType, isElasticsearchCompatibleDatabaseType, isSolrDatabaseType, type DatabaseType } from "@/types/database";
import { isProvenReadOnlyCypher } from "./cypherReadOnly";

export type SqlRiskLevel = "read" | "write" | "ddl" | "transaction" | "unknown";

export interface SqlRiskStatementAssessment {
  risk: SqlRiskLevel;
  firstKeyword?: string;
}

export interface SqlRiskAssessment extends SqlRiskStatementAssessment {
  statements: SqlRiskStatementAssessment[];
}

interface SqlRiskOptions {
  dialect?: DatabaseType | string;
}

export interface SqlRiskToken {
  text: string;
  normalized: string;
}

const READ_KEYWORDS = new Set(["select", "show", "describe", "desc", "values", "table"]);
const WRITE_KEYWORDS = new Set(["insert", "update", "delete", "merge", "replace", "upsert", "load", "call", "exec", "execute", "flush"]);
export const SQL_DDL_KEYWORDS = new Set(["create", "alter", "drop", "truncate", "rename", "grant", "revoke", "deny", "comment", "reindex", "vacuum", "optimize"]);
const TRANSACTION_KEYWORDS = new Set(["begin", "start", "commit", "rollback", "abort", "savepoint", "release"]);
export const SQL_EXPLAIN_OPTION_KEYWORDS = new Set(["explain", "analyze", "analyse", "verbose", "query", "plan", "format", "type", "costs", "buffers", "timing", "summary", "settings", "wal", "generic_plan"]);
export const SQL_PRIMARY_STATEMENT_KEYWORDS = new Set([...READ_KEYWORDS, ...WRITE_KEYWORDS, ...SQL_DDL_KEYWORDS, ...TRANSACTION_KEYWORDS, "with", "copy", "pragma", "use", "set"]);
const DDL_KEYWORDS = SQL_DDL_KEYWORDS;
const EXPLAIN_OPTION_KEYWORDS = SQL_EXPLAIN_OPTION_KEYWORDS;
const PRIMARY_STATEMENT_KEYWORDS = SQL_PRIMARY_STATEMENT_KEYWORDS;
const SAFE_READ_PRAGMA_NAMES = new Set(["table_info", "table_xinfo", "index_list", "index_info", "foreign_key_list", "database_list", "compile_options", "data_version"]);

/**
 * Engines whose lexer treats `#` as a line-comment opener and a backslash as a
 * string escape. Both rules are MySQL family features: on SQL Server `#tmp` is a
 * temporary table, and on PostgreSQL `standard_conforming_strings` is on by
 * default, so `'dir\'` is a complete string. Assuming the MySQL rules everywhere
 * hides SQL from the safety scans — `SELECT * FROM #tmp; DELETE FROM prod.users;`
 * (SQL Server) and `SELECT 'dir\'; DELETE FROM users;` (PostgreSQL) would
 * otherwise be read as one read-only statement and auto-execute.
 *
 * Mirrors `is_mysql_compatible_database` in `crates/dbx-sql-core/src/sql.rs`,
 * which gates `supports_hash_line_comments` the same way, and
 * `SqlScanLexerRules` in `crates/dbx-core/src/safety/production_safety.rs`.
 * An unknown dialect is deliberately not treated as MySQL: keeping `#` and
 * backslashes literal can only split more statements than before, which raises
 * the assessed risk rather than lowering it.
 */
const MYSQL_LEXER_DATABASE_TYPES = new Set<string>(["mysql", "doris", "starrocks", "manticoresearch", "goldendb"]);

export function usesMysqlLexerRules(dialect?: DatabaseType | string): boolean {
  return typeof dialect === "string" && MYSQL_LEXER_DATABASE_TYPES.has(dialect.trim().toLowerCase());
}

/**
 * DuckDB and PostgreSQL-family engines read backslashes as escapes inside
 * `E'...'` literals while keeping them literal in ordinary strings.
 * The `E`/`e` must start its own token, so
 * `DATE'2020-01-01'` and `x$e'...'` stay ordinary strings. Mirrors the
 * `postgres_escape_strings` rule of `SqlScanLexerRules` in
 * `crates/dbx-core/src/safety/production_safety.rs`.
 */
const POSTGRES_ESCAPE_STRING_DATABASE_TYPES = new Set<string>(["postgres", "opengauss", "gaussdb", "vastbase", "kingbase", "highgo", "uxdb", "kwdb", "duckdb"]);

export function usesPostgresEscapeStrings(dialect?: DatabaseType | string): boolean {
  return typeof dialect === "string" && POSTGRES_ESCAPE_STRING_DATABASE_TYPES.has(dialect.trim().toLowerCase());
}

/**
 * True when the `E'`/`e'` introducer before `quoteIndex` starts its own token,
 * so `DATE'2020-01-01'` and `x$e'...'` stay ordinary strings. Mirrors
 * `ends_with_escape_string_prefix` in `crates/dbx-core/src/safety/production_safety.rs`.
 */
export function endsWithEscapeStringPrefix(sql: string, quoteIndex: number): boolean {
  const introducer = sql[quoteIndex - 1];
  if (introducer !== "E" && introducer !== "e") return false;
  const before = sql[quoteIndex - 2];
  return before === undefined || !/[\p{L}\p{N}_$]/u.test(before);
}

/**
 * Oracle alternative quoting: `q'...'` / `nq'...'` literals delimited by
 * `[`/`]`, `{`/`}`, `(`/`)`, `<`/`>` or a self-delimiting character, where the
 * quote character may appear inside the literal unchanged. Mirrors
 * `skipOracleAlternativeQuoted` in `apps/desktop/src/lib/sql/sqlParameters.ts`
 * and the Oracle branch of `tokenizeSqlSemantic`.
 */
const ORACLE_ALTERNATIVE_QUOTE_DATABASE_TYPES = new Set<string>(["oracle", "oceanbase-oracle"]);

export function usesOracleAlternativeQuotes(dialect?: DatabaseType | string): boolean {
  return typeof dialect === "string" && ORACLE_ALTERNATIVE_QUOTE_DATABASE_TYPES.has(dialect.trim().toLowerCase());
}

/**
 * Returns the index past the closing quote of the alternative-quoted literal
 * starting at `index` (the `q`/`n` of `q'...'` / `nq'...'`), or `undefined`
 * when this is not such a literal. The introducer must start its own token, so
 * `aq'...'` and `q '...'` stay ordinary strings.
 */
export function readOracleAlternativeQuoteEnd(sql: string, index: number): number | undefined {
  let quoteIndex = index;
  const first = sql[quoteIndex]?.toLowerCase();
  if (first === "n") {
    if (sql[quoteIndex + 1]?.toLowerCase() !== "q") return undefined;
    quoteIndex += 1;
  } else if (first !== "q") {
    return undefined;
  }
  if (sql[quoteIndex + 1] !== "'") return undefined;
  const previous = sql[index - 1];
  if (previous !== undefined && /[\p{L}\p{N}_$#]/u.test(previous)) return undefined;

  const openerCodePoint = sql.codePointAt(quoteIndex + 2);
  if (openerCodePoint === undefined) return undefined;
  const opener = String.fromCodePoint(openerCodePoint);
  if (/\s/.test(opener)) return undefined;
  const closer = ({ "[": "]", "{": "}", "(": ")", "<": ">" } as Record<string, string>)[opener] ?? opener;
  const end = sql.indexOf(closer + "'", quoteIndex + 2 + opener.length);
  return end === -1 ? sql.length : end + closer.length + 1;
}

const RISK_ORDER: Record<SqlRiskLevel, number> = {
  read: 0,
  write: 1,
  ddl: 2,
  transaction: 3,
  unknown: 4,
};

export function splitSqlStatementsForSafety(sql: string, dialect?: DatabaseType | string): string[] {
  return sqlSafetyText(sql, dialect)
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
}

export function classifySqlRisk(sql: string, options: SqlRiskOptions = {}): SqlRiskAssessment {
  if (options.dialect === "neo4j") {
    const assessment: SqlRiskStatementAssessment = { risk: isProvenReadOnlyCypher(sql) ? "read" : "unknown", firstKeyword: "cypher" };
    return { ...assessment, statements: [assessment] };
  }
  const mongoStatements = mongoShellStatements(sql, options.dialect);
  if (mongoStatements) {
    const highest = highestRiskStatement(mongoStatements);
    return { ...highest, statements: mongoStatements };
  }

  // REST requests carry a JSON body that must not be split on semicolons, and
  // every request in the text is classified so the highest risk wins.
  const searchEngineRisk = searchEngineAssessment(sql, options.dialect, { elasticsearch: classifyElasticsearchSourceRisk, solr: classifySolrSourceRisk, couchdb: classifyCouchDbSourceRisk });
  if (searchEngineRisk) return { ...searchEngineRisk, statements: [searchEngineRisk] };

  const statements = splitSqlStatementsForSafety(sql, options.dialect).map((statement) => classifySqlStatementRisk(statement, options));
  if (!statements.length) return { risk: "unknown", statements: [] };
  const highest = statements.reduce<SqlRiskStatementAssessment>((current, statement) => (RISK_ORDER[statement.risk] > RISK_ORDER[current.risk] ? statement : current), { risk: "read" });
  return { ...highest, statements };
}

export function classifySqlStatementRisk(sql: string, options: SqlRiskOptions = {}): SqlRiskStatementAssessment {
  if (options.dialect === "neo4j") return { risk: isProvenReadOnlyCypher(sql) ? "read" : "unknown", firstKeyword: "cypher" };
  const mongoStatements = mongoShellStatements(sql, options.dialect);
  if (mongoStatements) return highestRiskStatement(mongoStatements);

  const dynamodbRisk = classifyDynamoDbStatementRisk(sql, options.dialect);
  if (dynamodbRisk) return dynamodbRisk;
  const searchEngineRisk = searchEngineAssessment(sql, options.dialect, { elasticsearch: classifyElasticsearchRequestRisk, solr: classifySolrRequestRisk, couchdb: classifyCouchDbRequestRisk });
  if (searchEngineRisk) return searchEngineRisk;
  return classifyTokens(tokenizeSqlForRisk(sql), options.dialect);
}

/**
 * Elasticsearch-compatible connections run REST requests whose method and path
 * decide the risk; `GET`/`POST _search` reads must not be mistaken for writes.
 * Text that is not a REST request (Elasticsearch SQL) falls through to the
 * ordinary SQL classification.
 *
 * The HTTP method is deliberately not reported as the first keyword: callers
 * map that keyword onto SQL semantics (`insert` is a low-risk write, `create`
 * is a schema change, ...), which a request path does not carry. Reporting
 * `rest` keeps REST mutations as opaque as they were before this branch existed.
 */
function searchEngineAssessment(
  sql: string,
  dialect: DatabaseType | string | undefined,
  classify: { elasticsearch: (value: string) => ElasticsearchRequestRisk | null; solr: (value: string) => ElasticsearchRequestRisk | null; couchdb: (value: string) => CouchDbRequestRisk | null },
): SqlRiskStatementAssessment | null {
  const databaseType = dialect as DatabaseType | undefined;
  const classifier = isSolrDatabaseType(databaseType) ? classify.solr : isCouchDbDatabaseType(databaseType) ? classify.couchdb : isElasticsearchCompatibleDatabaseType(databaseType) ? classify.elasticsearch : null;
  if (!classifier) return null;
  const risk = classifier(sql);
  if (!risk) return null;
  return { risk: risk === "read" ? "read" : risk === "write" ? "write" : "ddl", firstKeyword: "rest" };
}

const MONGO_READ_KINDS = new Set<MongoCommand["kind"]>(["find", "findExplain", "findOne", "countDocuments", "distinct", "getIndexes", "collectionStats", "version", "showDatabases", "showCollections", "use"]);
const MONGO_DDL_KINDS = new Set<MongoCommand["kind"]>(["createIndex", "dropIndex", "dropIndexes", "dropCollection", "createUser"]);

/**
 * Mongo query tabs execute shell commands through the structured Mongo path,
 * not the SQL tokenizer. Classify the same parsed command kinds here so
 * production protection does not turn ordinary reads into write confirmations.
 * Unknown or unparsed commands remain unsafe by falling through to the generic
 * classifier.
 */
function mongoShellStatements(sql: string, dialect: DatabaseType | string | undefined): SqlRiskStatementAssessment[] | null {
  if (dialect !== "mongodb") return null;
  const commands = splitMongoCommandRanges(sql);
  if (!commands.length) return null;

  return commands.map(({ command }) => ({
    risk: mongoCommandRisk(command),
    firstKeyword: command.kind,
  }));
}

function highestRiskStatement(statements: SqlRiskStatementAssessment[]): SqlRiskStatementAssessment {
  return statements.reduce<SqlRiskStatementAssessment>((current, statement) => (RISK_ORDER[statement.risk] > RISK_ORDER[current.risk] ? statement : current), { risk: "read" });
}

function mongoCommandRisk(command: MongoCommand): SqlRiskLevel {
  if (MONGO_READ_KINDS.has(command.kind)) return "read";
  if (command.kind === "aggregate") return mongoAggregateWriteStage(command.pipeline) ? "write" : "read";
  if (command.kind === "runCommand") return "unknown";
  if (MONGO_DDL_KINDS.has(command.kind)) return "ddl";
  return "write";
}

function classifyDynamoDbStatementRisk(sql: string, dialect?: DatabaseType | string): SqlRiskStatementAssessment | null {
  if (dialect !== "dynamodb") return null;
  const header = sql
    .split(/\r?\n/)
    .find((line) => line.trim())
    ?.trim()
    .toUpperCase();
  if (header === "DBX DYNAMODB SCAN" || header === "DBX DYNAMODB QUERY / SCAN") {
    return { risk: "read", firstKeyword: "dbx" };
  }
  if (header === "DBX DYNAMODB INSERT ITEM" || header === "DBX DYNAMODB PUT ITEM" || header === "DBX DYNAMODB DELETE ITEM") {
    return { risk: "write", firstKeyword: "dbx" };
  }
  if (header?.startsWith("DBX DYNAMODB")) return { risk: "unknown", firstKeyword: "dbx" };
  return null;
}

export function isSqlRiskMutation(risk: SqlRiskLevel): boolean {
  return risk !== "read";
}

export function sqlSafetyText(sql: string, dialect?: DatabaseType | string, opaqueIdentifiers = false): string {
  const mysqlLexer = usesMysqlLexerRules(dialect);
  const postgresEscapeStrings = usesPostgresEscapeStrings(dialect);
  const oracleAlternativeQuotes = usesOracleAlternativeQuotes(dialect);
  let output = "";
  let statementStart = 0;
  let duckdbQuery: boolean | undefined;
  let index = 0;

  while (index < sql.length) {
    const char = sql[index] ?? "";
    const next = sql[index + 1] ?? "";

    if (char === "-" && next === "-") {
      index += 2;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") index += 1;
      output += " ";
      continue;
    }

    if (char === "#" && mysqlLexer) {
      index += 1;
      while (index < sql.length && sql[index] !== "\n" && sql[index] !== "\r") index += 1;
      output += " ";
      continue;
    }

    if (char === "/" && next === "*") {
      const close = sql.indexOf("*/", index + 2);
      if (close < 0) return output;
      const executablePrefixLength = mysqlExecutableCommentPrefixLength(sql, index);
      if (executablePrefixLength > 0) {
        const bodyStart = skipExecutableCommentVersion(sql, index + executablePrefixLength);
        output += ` ${sqlSafetyText(sql.slice(bodyStart, close), opaqueIdentifiers ? dialect : undefined, opaqueIdentifiers)} `;
      } else {
        output += " ";
      }
      index = close + 2;
      continue;
    }

    const dollarQuote = dollarQuoteTagAt(sql, index);
    if (dollarQuote) {
      const close = sql.indexOf(dollarQuote, index + dollarQuote.length);
      index = close < 0 ? sql.length : close + dollarQuote.length;
      output += " ";
      continue;
    }

    if (oracleAlternativeQuotes && (char === "q" || char === "Q" || char === "n" || char === "N")) {
      const alternativeQuoteEnd = readOracleAlternativeQuoteEnd(sql, index);
      if (alternativeQuoteEnd !== undefined) {
        index = alternativeQuoteEnd;
        output += " ";
        continue;
      }
    }

    if (char === "'") {
      const backslashEscapes = mysqlLexer || (postgresEscapeStrings && endsWithEscapeStringPrefix(sql, index));
      index = readQuotedEnd(sql, index, "'", "'", backslashEscapes);
      output += " ";
      continue;
    }

    // DuckDB brackets delimit list expressions and subscripts, so scan their contents normally.
    if (char === '"' || char === "`" || (char === "[" && dialect !== "duckdb")) {
      const close = char === "[" ? "]" : char;
      const end = readQuotedEnd(sql, index, char, close, mysqlLexer);
      if (opaqueIdentifiers) {
        output += " _ ";
        index = end;
        continue;
      }
      // Keep DuckDB query identifiers opaque so names like "comment" and "into" cannot act as keywords.
      if (dialect === "duckdb" && char === '"') {
        duckdbQuery ??= /^[\s(]*(?:from|with|select)\b/i.test(output.slice(statementStart));
        if (duckdbQuery) {
          output += " _ ";
          index = end;
          continue;
        }
      }
      output += ` ${unquoteIdentifier(sql.slice(index, end), char, close).replace(/[;]/g, " ")} `;
      index = end;
      continue;
    }

    output += char;
    if (char === ";") {
      statementStart = output.length;
      duckdbQuery = undefined;
    }
    index += 1;
  }

  return output;
}

export function tokenizeSqlForRisk(sql: string): SqlRiskToken[] {
  const tokens: SqlRiskToken[] = [];
  const re = /[A-Za-z_@$#][A-Za-z0-9_@$#-]*|[0-9]+|[(),.;*]|\S/g;
  for (const match of sql.matchAll(re)) {
    const text = match[0];
    tokens.push({ text, normalized: /^[A-Za-z_@$#]/.test(text) ? text.toLowerCase() : text });
  }
  return tokens;
}

function classifyTokens(tokens: SqlRiskToken[], dialect?: string): SqlRiskStatementAssessment {
  const useful = trimWrappingParentheses(tokens);
  const firstKeyword = useful.find((token) => /^[a-z_]/i.test(token.text))?.normalized;
  if (!firstKeyword) return { risk: "unknown" };

  // DuckDB accepts FROM-first queries. Keep embedded writes and SELECT INTO guarded.
  if (dialect === "duckdb" && useful[0]?.normalized === "from") {
    return { risk: hasTopLevelSelectInto(useful) ? "write" : (highestRiskInTokens(useful, true) ?? "read"), firstKeyword };
  }

  if (READ_KEYWORDS.has(firstKeyword)) {
    return { risk: firstKeyword === "select" && hasTopLevelSelectInto(useful) ? "write" : "read", firstKeyword };
  }

  if (firstKeyword === "with") {
    return { risk: highestRiskInTokens(useful, dialect === "duckdb") ?? "read", firstKeyword };
  }

  if (firstKeyword === "explain") {
    return classifyExplainTokens(useful);
  }

  if (firstKeyword === "copy") {
    return { risk: classifyCopyTokens(useful), firstKeyword };
  }

  if (firstKeyword === "pragma") {
    return { risk: classifyPragmaTokens(useful), firstKeyword };
  }

  if (firstKeyword === "use") return { risk: "read", firstKeyword };
  if (firstKeyword === "set") return { risk: classifySetTokens(useful), firstKeyword };
  if (WRITE_KEYWORDS.has(firstKeyword)) return { risk: "write", firstKeyword };
  if (DDL_KEYWORDS.has(firstKeyword)) return { risk: "ddl", firstKeyword };
  if (TRANSACTION_KEYWORDS.has(firstKeyword)) return { risk: "transaction", firstKeyword };

  // Unknown statements are treated as unsafe until a dialect-aware parser can
  // prove they are read-only.
  return { risk: "unknown", firstKeyword };
}

function classifyExplainTokens(tokens: SqlRiskToken[]): SqlRiskStatementAssessment {
  const analyze = tokens.some((token) => token.normalized === "analyze" || token.normalized === "analyse");
  const innerIndex = tokens.findIndex((token, index) => index > 0 && PRIMARY_STATEMENT_KEYWORDS.has(token.normalized) && !EXPLAIN_OPTION_KEYWORDS.has(token.normalized));
  if (innerIndex < 0) return { risk: "read", firstKeyword: "explain" };
  const inner = classifyTokens(tokens.slice(innerIndex));
  if (!analyze) return { risk: inner.risk === "unknown" ? "unknown" : "read", firstKeyword: "explain" };
  return { risk: inner.risk, firstKeyword: inner.firstKeyword ?? "explain" };
}

function classifyCopyTokens(tokens: SqlRiskToken[]): SqlRiskLevel {
  if (tokens.some((token) => token.normalized === "from")) return "write";
  if (tokens.some((token) => token.normalized === "to")) return "read";
  return "unknown";
}

function classifyPragmaTokens(tokens: SqlRiskToken[]): SqlRiskLevel {
  const name = tokens.find((token, index) => index > 0 && /^[a-z_]/i.test(token.text))?.normalized;
  if (name && SAFE_READ_PRAGMA_NAMES.has(name) && !tokens.some((token) => token.text === "=")) return "read";
  return "write";
}

function classifySetTokens(tokens: SqlRiskToken[]): SqlRiskLevel {
  const setIndex = tokens.findIndex((token) => token.normalized === "set");
  const afterSet = setIndex >= 0 ? tokens.slice(setIndex + 1) : tokens;

  // Verify there are no write/ddl/transaction verbs in subqueries or clauses.
  // Scalar function calls like replace(...) and insert(...) are allowed.
  const innerRisk = highestRiskInTokens(afterSet, true);
  if (innerRisk) return innerRisk;

  let hasAssignment = false;
  for (const token of afterSet) {
    const norm = token.normalized;
    if (norm === "password") return "write";
    if (norm === "global" || norm === "persist" || norm === "persist_only") return "write";
    if (norm.startsWith("@@global") || norm.startsWith("@@persist")) return "write";
    if (norm === "outfile" || norm === "dumpfile") return "write";
    if (norm === "call" || norm === "exec" || norm === "execute") return "write";
    if (token.text === "=" || token.text === ":=" || norm === "to") {
      hasAssignment = true;
    }
  }

  if (hasAssignment) return "read";

  const first = afterSet[0]?.normalized;
  const second = afterSet[1]?.normalized;
  if (first === "names" || first === "charset") return "read";
  if (first === "character" && second === "set") return "read";
  if (first === "time" && second === "zone") return "read";

  return "unknown";
}

function highestRiskInTokens(tokens: SqlRiskToken[], allowScalarCalls = false): SqlRiskLevel | undefined {
  let result: SqlRiskLevel | undefined;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const norm = token.normalized;
    if (allowScalarCalls && (norm === "replace" || norm === "insert") && tokens[i + 1]?.text === "(") {
      continue;
    }
    const risk = WRITE_KEYWORDS.has(norm) ? "write" : DDL_KEYWORDS.has(norm) ? "ddl" : TRANSACTION_KEYWORDS.has(norm) ? "transaction" : undefined;
    if (risk && (!result || RISK_ORDER[risk] > RISK_ORDER[result])) result = risk;
  }
  return result;
}

function hasTopLevelSelectInto(tokens: SqlRiskToken[]): boolean {
  let depth = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;
    if (token.text === "(") depth += 1;
    if (token.text === ")") depth = Math.max(0, depth - 1);
    if (depth !== 0) continue;
    if (token.normalized === "into") return true;
  }
  return false;
}

function trimWrappingParentheses(tokens: SqlRiskToken[]): SqlRiskToken[] {
  let start = 0;
  let end = tokens.length;
  while (tokens[start]?.text === "(" && matchingParenIndex(tokens, start) === end - 1) {
    start += 1;
    end -= 1;
  }
  return tokens.slice(start, end);
}

function matchingParenIndex(tokens: readonly SqlRiskToken[], openIndex: number): number {
  let depth = 0;
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index]?.text === "(") depth += 1;
    if (tokens[index]?.text === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function mysqlExecutableCommentPrefixLength(sql: string, index: number): number {
  if (sql[index] !== "/" || sql[index + 1] !== "*") return 0;
  if (sql[index + 2] === "!") return 3;
  if (sql[index + 2] === "M" && sql[index + 3] === "!") return 4;
  return 0;
}

function skipExecutableCommentVersion(sql: string, index: number): number {
  let cursor = index;
  while (cursor < sql.length && /[0-9\s]/.test(sql[cursor] ?? "")) cursor += 1;
  return cursor;
}

function dollarQuoteTagAt(sql: string, index: number): string | undefined {
  const match = sql.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/);
  return match?.[0];
}

function readQuotedEnd(sql: string, start: number, open: string, close: string, backslashEscapes: boolean): number {
  let index = start + open.length;
  while (index < sql.length) {
    if (backslashEscapes && sql[index] === "\\" && (open === "'" || open === '"')) {
      index += 2;
      continue;
    }
    if (sql.startsWith(close, index)) {
      if (sql.startsWith(close + close, index)) {
        index += close.length * 2;
        continue;
      }
      return index + close.length;
    }
    index += 1;
  }
  return sql.length;
}

function unquoteIdentifier(value: string, open: string, close: string): string {
  if (!value.startsWith(open) || !value.endsWith(close)) return value;
  return value.slice(open.length, value.length - close.length).replaceAll(close + close, close);
}
