import { DATABASE_SCHEMA_QUALIFIED_TYPES } from "@/lib/database/databaseCapabilitySets";
import { isSchemaAware, usesDatabaseObjectTreeMode } from "@/lib/database/databaseCapabilities";
import { routineDefinitionPosition } from "@/lib/sql/routineBlockLayout";
import type { SqlFormatDialect } from "@/lib/sql/sqlFormatter";
import { tokenIsIdentifier, tokenizeSqlSemantic } from "@/lib/sql/semantic/tokens";
import type { SqlSemanticToken } from "@/lib/sql/semantic/types";
import { dropsSchemaQualifier, quoteTableDataIdentifier, quoteTableIdentifierIfNeeded } from "@/lib/table/tableSelectSql";
import type { DatabaseType } from "@/types/database";

export interface DdlSpan {
  start: number;
  end: number;
}

export type DdlNameTargetKind = "table" | "view" | "index" | "trigger" | "column";

export interface DdlNameTarget {
  /** Token indexes of every identifier part of the qualified name. */
  parts: number[];
  /**
   * Trailing parts that must survive a rewrite. `COMMENT ON COLUMN t.c` keeps
   * two (`t.c`), everything else keeps the bare object name.
   */
  keep: number;
  /**
   * Whether a leading database segment may be inserted by database-prefixed
   * engines (MySQL/SQL Server). Index names are scoped to their table on those
   * engines (`CREATE INDEX db.idx` is invalid on MySQL and SQL Server).
   */
  qualifiable: boolean;
  /** Object role of this name, used to apply engine-specific schema rules. */
  kind: DdlNameTargetKind;
  /** True when the target appears inside `CREATE ... INDEX` (vs `ALTER/DROP/COMMENT INDEX`). */
  inCreateIndex?: boolean;
  /** True when the target appears inside a `USING INDEX <name>` clause. */
  inUsingIndex?: boolean;
}

/** Object keywords that can follow `CREATE` once its modifiers are consumed. */
const DDL_CREATE_OBJECT_WORDS = new Set(["table", "view", "index", "trigger"]);

/**
 * Modifiers that may appear between `CREATE` and the object keyword. Anything
 * outside this set (`function`, `procedure`, `sequence`, ...) is treated as an
 * object kind we do not rewrite, which keeps unrelated DDL untouched.
 */
const DDL_CREATE_MODIFIER_WORDS = new Set([
  "bitmap",
  "blockchain",
  "clustered",
  "columnstore",
  "duplicated",
  "editionable",
  "external",
  "force",
  "fulltext",
  "global",
  "immutable",
  "local",
  "materialized",
  "noforce",
  "nonclustered",
  "noneditionable",
  "or",
  "private",
  "public",
  "replace",
  "sharded",
  "spatial",
  "temp",
  "temporary",
  "unique",
  "unlogged",
]);

const DDL_ALTER_OBJECT_WORDS = new Set(["table", "view", "index", "trigger"]);
const DDL_DROP_OBJECT_WORDS = new Set(["table", "view", "index", "trigger"]);
const DDL_COMMENT_OBJECT_WORDS = new Set(["table", "view", "index", "materialized"]);

/**
 * Keywords that may follow `USING INDEX` in Oracle / OceanBase Oracle without
 * naming an explicit index (they introduce storage or constraint state for an
 * implicitly created index).
 */
const USING_INDEX_OPTION_WORDS = new Set([
  "compress",
  "compute",
  "disable",
  "enable",
  "global",
  "indexing",
  "initrans",
  "invisible",
  "local",
  "logging",
  "maxtrans",
  "nocompress",
  "nologging",
  "noparallel",
  "norely",
  "nosort",
  "novalidate",
  "online",
  "parallel",
  "partial",
  "pctfree",
  "pctthreshold",
  "pctused",
  "rely",
  "reverse",
  "segment",
  "sort",
  "storage",
  "tablespace",
  "validate",
  "visible",
]);

const TRIGGER_BODY_STOP_WORDS = new Set(["begin", "call", "compound", "declare", "when"]);
const TRIGGER_NON_TABLE_ON_WORDS = new Set(["database", "schema"]);

/**
 * Schema-aware engines whose `CREATE INDEX` and `USING INDEX` statements accept
 * a schema-qualified index name (`CREATE INDEX "SCHEMA"."IDX" ON ...`).
 * PostgreSQL-family engines forbid a schema prefix on the index name in
 * `CREATE INDEX` (the index always inherits its table's schema).
 */
const SCHEMA_QUALIFIED_CREATE_INDEX_TYPES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "dameng", "yashandb", "oscar", "db2", "saphana", "xugu", "sundb"]);

/** Schema-aware engines whose trigger names live in a schema namespace (`"SCHEMA"."TRG"`). */
const SCHEMA_QUALIFIED_TRIGGER_NAME_TYPES = new Set<DatabaseType>(["oracle", "oceanbase-oracle", "dameng", "yashandb", "oscar", "db2", "saphana", "xugu", "sundb"]);

/** Schema-aware engines that do not use standard toggleable schema-prefixed SQL DDL. */
const DDL_SCHEMA_PREFERENCE_EXCLUDED_TYPES = new Set<DatabaseType>(["iotdb", "spanner", "gbase8s"]);

/**
 * Whether viewing DDL for this database supports toggling schema qualifiers
 * (`"SCHEMA"."OBJECT"`). Covers Oracle, OceanBase Oracle, PostgreSQL, Dameng,
 * Kingbase, GaussDB, openGauss, and other schema-aware SQL engines whose
 * qualifiers are optional, while excluding database-qualified engines
 * (MySQL/SQLite) and three-part engines that always require schema (SQL Server,
 * Snowflake, Trino, Presto).
 */
export function supportsDdlSchemaPreference(databaseType: DatabaseType | undefined): boolean {
  return databaseType !== undefined && isSchemaAware(databaseType) && !usesDatabaseObjectTreeMode(databaseType) && !DATABASE_SCHEMA_QUALIFIED_TYPES.has(databaseType) && !DDL_SCHEMA_PREFERENCE_EXCLUDED_TYPES.has(databaseType);
}

/** Skips an optional keyword sequence, returning the original index when it does not match. */
function skipDdlWords(tokens: readonly SqlSemanticToken[], index: number, end: number, words: readonly string[]): number {
  let cursor = index;
  for (const word of words) {
    const token = tokens[cursor];
    if (cursor >= end || !token || token.kind !== "word" || token.normalized !== word) return index;
    cursor += 1;
  }
  return cursor;
}

/** Token indexes of every identifier part of the qualified name starting at `start`. */
function readDdlQualifiedName(tokens: readonly SqlSemanticToken[], start: number, end: number): number[] | undefined {
  if (start >= end || !tokenIsIdentifier(tokens[start])) return undefined;
  const parts = [start];
  let cursor = start + 1;
  while (cursor + 1 < end && tokens[cursor]!.text === "." && tokenIsIdentifier(tokens[cursor + 1])) {
    parts.push(cursor + 1);
    cursor += 2;
  }
  return parts;
}

function findDdlKeyword(tokens: readonly SqlSemanticToken[], start: number, end: number, word: string, targetDepth = 0): number {
  for (let cursor = start; cursor < end; cursor += 1) {
    const token = tokens[cursor]!;
    if (token.depth === targetDepth && token.kind === "word" && token.normalized === word) return cursor;
  }
  return -1;
}

function findClosingParen(tokens: readonly SqlSemanticToken[], openIndex: number, end: number): number {
  const open = tokens[openIndex];
  if (!open || open.text !== "(") return -1;
  for (let cursor = openIndex + 1; cursor < end; cursor += 1) {
    if (tokens[cursor]!.text === ")" && tokens[cursor]!.depth === open.depth) return cursor;
  }
  return -1;
}

/**
 * Collects explicit index names from `USING INDEX <index_name>` clauses (and
 * nested `USING INDEX (CREATE ... INDEX ...)` definitions) inside a
 * `CREATE TABLE` or `ALTER TABLE` statement. Never touches `REFERENCES`
 * clauses, whose schema (`r_owner`) may belong to another schema.
 */
function collectUsingIndexTargets(tokens: readonly SqlSemanticToken[], start: number, end: number, out: DdlNameTarget[]): void {
  for (let cursor = start; cursor + 2 < end; cursor += 1) {
    const first = tokens[cursor]!;
    const second = tokens[cursor + 1]!;
    if (first.kind !== "word" || first.normalized !== "using" || second.kind !== "word" || second.normalized !== "index") continue;
    const candidate = tokens[cursor + 2]!;
    if (candidate.text === "(") {
      const closeIndex = findClosingParen(tokens, cursor + 2, end);
      if (closeIndex > cursor + 3) {
        collectDdlStatementNameTargets(tokens, cursor + 3, closeIndex, out, candidate.depth + 1);
        cursor = closeIndex;
      }
      continue;
    }
    if (!tokenIsIdentifier(candidate)) continue;
    if (candidate.kind === "word" && USING_INDEX_OPTION_WORDS.has(candidate.normalized)) continue;
    const nameParts = readDdlQualifiedName(tokens, cursor + 2, end);
    if (nameParts) {
      out.push({ parts: nameParts, keep: 1, qualifiable: false, kind: "index", inUsingIndex: true });
      cursor = nameParts[nameParts.length - 1]!;
    }
  }
}

/** Every qualified name a DDL statement addresses, in source order. */
export function collectDdlStatementNameTargets(tokens: readonly SqlSemanticToken[], from: number, to: number, out: DdlNameTarget[], baseDepth = 0, dialect?: SqlFormatDialect): void {
  let index = from;
  const plsql = dialect === "oracle" || dialect === "dameng";
  // SQL*Plus may put a standalone slash between END; and ALTER TRIGGER.
  // Oracle `DBMS_METADATA.GET_DDL('TRIGGER', ...)` places a SQL*Plus `/` block
  // terminator between `END;` and `ALTER TRIGGER ... ENABLE`.
  while (index < to && (tokens[index]!.kind === "comment" || (plsql && tokens[index]!.text === "/"))) index += 1;
  const head = tokens[index];
  if (!head || head.kind !== "word") return;

  if (head.normalized === "create") {
    const routine = plsql ? routineDefinitionPosition(tokens, index) : -1;
    let cursor = tokens[routine]?.normalized === "trigger" ? routine : index + 1;
    while (cursor < to) {
      const token = tokens[cursor]!;
      if (token.kind !== "word") return;
      if (DDL_CREATE_OBJECT_WORDS.has(token.normalized)) break;
      if (!DDL_CREATE_MODIFIER_WORDS.has(token.normalized)) return;
      cursor += 1;
    }
    const objectWord = tokens[cursor];
    if (!objectWord) return;
    cursor = skipDdlWords(tokens, cursor + 1, to, ["if", "not", "exists"]);
    const nameParts = readDdlQualifiedName(tokens, cursor, to);
    if (!nameParts) return;
    const objectKind = objectWord.normalized as DdlNameTargetKind;
    out.push({
      parts: nameParts,
      keep: 1,
      qualifiable: objectKind !== "index" && objectKind !== "trigger",
      kind: objectKind,
      ...(objectKind === "index" ? { inCreateIndex: true } : {}),
    });
    const afterName = nameParts[nameParts.length - 1]! + 1;
    if (objectKind === "index") {
      const onIndex = findDdlKeyword(tokens, afterName, to, "on", baseDepth);
      if (onIndex < 0) return;
      const tableStart = dialect === "postgres" ? skipDdlWords(tokens, onIndex + 1, to, ["only"]) : onIndex + 1;
      const tableParts = readDdlQualifiedName(tokens, tableStart, to);
      if (tableParts) out.push({ parts: tableParts, keep: 1, qualifiable: true, kind: "table" });
      return;
    }
    if (objectKind === "trigger") {
      for (let scan = afterName; scan < to; scan += 1) {
        const token = tokens[scan]!;
        if (token.depth !== baseDepth || token.kind !== "word") continue;
        if (TRIGGER_BODY_STOP_WORDS.has(token.normalized)) break;
        if (token.normalized !== "on") continue;
        const targetToken = tokens[scan + 1];
        if (!targetToken || (targetToken.kind === "word" && TRIGGER_NON_TABLE_ON_WORDS.has(targetToken.normalized))) break;
        const tableParts = readDdlQualifiedName(tokens, scan + 1, to);
        // A trigger can belong to a different schema than its target table.
        if (plsql && tableParts && tableParts.length > 1 && (nameParts.length !== 2 || tableParts.length !== 2 || tokens[tableParts[0]!]!.normalized !== tokens[nameParts[0]!]!.normalized)) break;
        if (tableParts) out.push({ parts: tableParts, keep: 1, qualifiable: false, kind: "table" });
        break;
      }
      return;
    }
    if (objectKind === "table") {
      collectUsingIndexTargets(tokens, afterName, to, out);
    }
    return;
  }

  if (head.normalized === "alter") {
    const objectWord = tokens[index + 1];
    if (!objectWord || objectWord.kind !== "word" || !DDL_ALTER_OBJECT_WORDS.has(objectWord.normalized)) return;
    const objectKind = objectWord.normalized as DdlNameTargetKind;
    let cursor = skipDdlWords(tokens, index + 2, to, ["if", "exists"]);
    if (objectKind === "table") cursor = skipDdlWords(tokens, cursor, to, ["only"]);
    const nameParts = readDdlQualifiedName(tokens, cursor, to);
    if (!nameParts) return;
    out.push({
      parts: nameParts,
      keep: 1,
      qualifiable: objectKind !== "index" && objectKind !== "trigger",
      kind: objectKind,
    });
    if (objectKind === "table") {
      collectUsingIndexTargets(tokens, nameParts[nameParts.length - 1]! + 1, to, out);
    }
    return;
  }

  if (head.normalized === "drop") {
    const objectWord = tokens[index + 1];
    if (!objectWord || objectWord.kind !== "word" || !DDL_DROP_OBJECT_WORDS.has(objectWord.normalized)) return;
    const objectKind = objectWord.normalized as DdlNameTargetKind;
    let cursor = skipDdlWords(tokens, index + 2, to, ["if", "exists"]);
    for (;;) {
      const nameParts = readDdlQualifiedName(tokens, cursor, to);
      if (!nameParts) return;
      out.push({
        parts: nameParts,
        keep: 1,
        qualifiable: objectKind !== "index" && objectKind !== "trigger",
        kind: objectKind,
      });
      cursor = nameParts[nameParts.length - 1]! + 1;
      if (tokens[cursor]?.text !== ",") return;
      cursor += 1;
    }
  }

  if (head.normalized === "truncate") {
    let cursor = index + 1;
    if (tokens[cursor]?.kind === "word" && ["table", "only"].includes(tokens[cursor]!.normalized)) cursor += 1;
    const nameParts = readDdlQualifiedName(tokens, cursor, to);
    if (nameParts) out.push({ parts: nameParts, keep: 1, qualifiable: true, kind: "table" });
    return;
  }

  if (head.normalized === "comment") {
    if (tokens[index + 1]?.normalized !== "on") return;
    const objectWord = tokens[index + 2];
    if (!objectWord || objectWord.kind !== "word") return;
    const isColumn = objectWord.normalized === "column";
    if (!isColumn && !DDL_COMMENT_OBJECT_WORDS.has(objectWord.normalized)) return;
    const nameStart = objectWord.normalized === "materialized" && tokens[index + 3]?.normalized === "view" ? index + 4 : index + 3;
    const nameParts = readDdlQualifiedName(tokens, nameStart, to);
    // `COMMENT ON COLUMN t.c` keeps `t.c`, so only the schema qualifier is added or dropped.
    if (nameParts) {
      const kind: DdlNameTargetKind = isColumn ? "column" : objectWord.normalized === "index" ? "index" : objectWord.normalized === "view" || objectWord.normalized === "materialized" ? "view" : "table";
      out.push({ parts: nameParts, keep: isColumn ? 2 : 1, qualifiable: false, kind });
    }
  }
}

/** Every qualified name addressed by the DDL statements in `sql`, in source order. */
export function ddlStatementNameTargets(sql: string, dialect: SqlFormatDialect): { targets: DdlNameTarget[]; tokens: readonly SqlSemanticToken[] } | undefined {
  const tokens = tokenizeSqlSemantic(sql, dialect === "sqlserver" ? "sqlserver" : dialect);
  if (tokens.some((token) => token.closed === false)) return undefined;
  const targets: DdlNameTarget[] = [];
  let statementStart = 0;
  for (let index = 0; index <= tokens.length; index += 1) {
    const token = tokens[index];
    if (token && !(token.kind === "punctuation" && token.text === ";" && token.depth === 0)) continue;
    collectDdlStatementNameTargets(tokens, statementStart, index, targets, 0, dialect);
    statementStart = index + 1;
  }
  return { targets, tokens };
}

export function applyDdlSpans(sql: string, spans: readonly { start: number; end: number; text?: string }[]): string {
  const ordered = [...spans].sort((left, right) => left.start - right.start);
  let result = sql;
  for (let index = ordered.length - 1; index >= 0; index -= 1) {
    const span = ordered[index]!;
    result = `${result.slice(0, span.start)}${span.text ?? ""}${result.slice(span.end)}`;
  }
  return result;
}

/**
 * Records the span covering the qualifier chain of a qualified name, keeping
 * only the trailing `keep` parts (`SYSTEM.TEST` with `keep: 1` removes `SYSTEM.`).
 */
export function collectDdlQualifierRemoval(tokens: readonly SqlSemanticToken[], parts: readonly number[], keep: number, out: DdlSpan[]): void {
  const firstKept = parts.length - keep;
  if (firstKept <= 0) return;
  out.push({ start: tokens[parts[0]!]!.span.start, end: tokens[parts[firstKept]!]!.span.start });
}

function canSchemaQualifyTarget(target: DdlNameTarget, databaseType: DatabaseType): boolean {
  if (target.inCreateIndex || target.inUsingIndex) return SCHEMA_QUALIFIED_CREATE_INDEX_TYPES.has(databaseType);
  if (target.kind === "trigger") return SCHEMA_QUALIFIED_TRIGGER_NAME_TYPES.has(databaseType);
  return true;
}

export interface DdlSchemaQualifierOptions {
  dialect: SqlFormatDialect;
  databaseType: DatabaseType | undefined;
  includeSchema: boolean;
  schema?: string;
  quoteIdentifiers?: boolean;
  identifierQuote?: string;
}

/**
 * Applies the DDL schema-qualification preference on schema-aware databases:
 *
 * - `includeSchema === true`: keeps every existing schema qualifier (including
 *   cross-schema `REFERENCES "R_OWNER"."REF_TABLE"` and cross-schema index
 *   owners) and inserts `schema.` onto unqualified tables, indexes, `USING INDEX`
 *   references, views, triggers, and `COMMENT ON` targets when `schema` is known.
 * - `includeSchema === false`: drops schema qualifiers from the statement's own
 *   object targets while leaving `TABLESPACE` and `REFERENCES` untouched.
 */
export function applyDdlSchemaQualifier(sql: string, options: DdlSchemaQualifierOptions): string {
  const { dialect, databaseType, includeSchema, schema, quoteIdentifiers, identifierQuote } = options;
  if (!sql || !supportsDdlSchemaPreference(databaseType)) return sql;

  if (includeSchema) {
    const trimmedSchema = schema?.trim();
    if (!trimmedSchema || !databaseType) return sql;
    const parsed = ddlStatementNameTargets(sql, dialect);
    if (!parsed) return sql;
    const quotedSchema = quoteIdentifiers === false ? quoteTableIdentifierIfNeeded(databaseType, trimmedSchema, identifierQuote) : quoteTableDataIdentifier(databaseType, trimmedSchema, identifierQuote);
    const prefix = `${quotedSchema}.`;
    const insertions: Array<DdlSpan & { text: string }> = [];
    for (const target of parsed.targets) {
      if (target.parts.length !== target.keep) continue;
      if (!canSchemaQualifyTarget(target, databaseType)) continue;
      const at = parsed.tokens[target.parts[0]!]!.span.start;
      insertions.push({ start: at, end: at, text: prefix });
    }
    if (insertions.length === 0) return sql;
    return applyDdlSpans(sql, insertions);
  }

  if (!dropsSchemaQualifier(databaseType, false)) return sql;
  const parsed = ddlStatementNameTargets(sql, dialect);
  if (!parsed) return sql;
  const removals: DdlSpan[] = [];
  for (const target of parsed.targets) collectDdlQualifierRemoval(parsed.tokens, target.parts, target.keep, removals);
  if (removals.length === 0) return sql;
  return applyDdlSpans(sql, removals);
}
