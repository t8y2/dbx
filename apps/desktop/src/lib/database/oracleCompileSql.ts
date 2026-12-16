/**
 * Oracle object compilation and the read-back of its result.
 *
 * Oracle's `ALTER <kind> <name> COMPILE` answers success even when the object ends up
 * INVALID: the verdict lives in `ALL_OBJECTS.STATUS`, not in the DDL's own result. So a
 * compile a user can trust is three statements -- the compile, the status read-back and,
 * only when that says INVALID, the `ALL_ERRORS` read-back for the diagnostics.
 *
 * The SQL builders are pure functions on purpose (the repo's Dameng/Xugu compile helpers
 * are the same shape) so the identifier and literal escaping is unit-testable without a
 * connection.
 */

import type { DatabaseType } from "@/types/database";
import { buildOracleCompileSql as buildDictionaryCompileSql, oracleCompileUnsupportedReason, type OracleCompileOptions } from "./oracleInvalidObjects";

interface OracleCompileTarget {
  /** The keyword in `ALTER <keyword> <name> COMPILE`. */
  keyword: string;
  /** Whether the statement has to end in `BODY` to name a body instead of the spec. */
  body: boolean;
}

/**
 * The kinds Oracle can recompile, in both the tree's lower-case and upper-case spellings.
 * A package and a type have no separate "body object": `COMPILE` reaches both parts and
 * `COMPILE BODY` reaches only the body, so the body kinds map onto the owning keyword.
 */
const ORACLE_COMPILE_TARGETS: Record<string, OracleCompileTarget> = {
  view: { keyword: "VIEW", body: false },
  procedure: { keyword: "PROCEDURE", body: false },
  function: { keyword: "FUNCTION", body: false },
  package: { keyword: "PACKAGE", body: false },
  "package-body": { keyword: "PACKAGE", body: true },
  trigger: { keyword: "TRIGGER", body: false },
  type: { keyword: "TYPE", body: false },
  "type-body": { keyword: "TYPE", body: true },
  VIEW: { keyword: "VIEW", body: false },
  PROCEDURE: { keyword: "PROCEDURE", body: false },
  FUNCTION: { keyword: "FUNCTION", body: false },
  PACKAGE: { keyword: "PACKAGE", body: false },
  PACKAGE_BODY: { keyword: "PACKAGE", body: true },
  TRIGGER: { keyword: "TRIGGER", body: false },
  TYPE: { keyword: "TYPE", body: false },
  TYPE_BODY: { keyword: "TYPE", body: true },
};

export interface OracleCompileSqlInput {
  objectType: string;
  name: string;
  schema?: string;
}

/** The compilable target for an object kind, or null when Oracle cannot recompile it. */
export function oracleCompileTarget(objectType: string): OracleCompileTarget | null {
  return ORACLE_COMPILE_TARGETS[objectType] ?? null;
}

/**
 * The dictionary spelling of an object kind (`package-body` -> `PACKAGE BODY`).
 *
 * `ALL_OBJECTS.OBJECT_TYPE` and `ALL_ERRORS.TYPE` share this spelling, which is what the
 * status and diagnostics read-backs filter on.
 */
export function oracleDictionaryObjectType(objectType: string): string | null {
  return oracleDictionaryErrorType(objectType);
}

/**
 * `ALL_ERRORS.TYPE` for an object kind: the body kinds are a separate dictionary
 * entry (`PACKAGE BODY`, `TYPE BODY`), everything else keeps the compile keyword.
 */
export function oracleDictionaryErrorType(objectType: string): string | null {
  const target = oracleCompileTarget(objectType);
  if (!target) return null;
  return target.body ? `${target.keyword} BODY` : target.keyword;
}

/**
 * `ALTER <kind> <schema>.<name> COMPILE[ BODY];`, or null for a kind Oracle cannot
 * recompile on this engine or a blank name.
 *
 * Delegates to the invalid-objects dialog's builder so both entry points compile
 * identically: `REUSE SETTINGS` where Oracle accepts it, and `wholeObject` so that a
 * package or type is compiled as a whole rather than only its specification -- the
 * user asked to recompile the object, and a specification-only compile would leave a
 * broken body INVALID while reporting success.
 */
export function buildOracleCompileSql(input: OracleCompileSqlInput & { databaseType: DatabaseType; options?: OracleCompileOptions }): string | null {
  const dictionaryType = oracleDictionaryObjectType(input.objectType);
  const name = input.name.trim();
  const owner = input.schema?.trim();
  if (!dictionaryType || !name || !owner) return null;
  if (oracleCompileUnsupportedReason(input.databaseType, dictionaryType, input.options)) return null;
  return `${buildDictionaryCompileSql(input.databaseType, owner, { name, type: dictionaryType }, { ...input.options, wholeObject: true })};`;
}

/**
 * The dictionary object types a compile verdict has to look at.
 *
 * `ALTER PACKAGE x COMPILE` / `ALTER TYPE x COMPILE` recompile both parts, so a spec
 * that compiles while its body does not is still an INVALID object; both statuses
 * decide the outcome. `COMPILE BODY` reaches the body alone.
 */
export function oracleCompileStatusUnits(objectType: string): string[] {
  const dictionaryType = oracleDictionaryObjectType(objectType);
  if (!dictionaryType) return [];
  if (dictionaryType === "PACKAGE" || dictionaryType === "TYPE") return [dictionaryType, `${dictionaryType} BODY`];
  return [dictionaryType];
}

/**
 * `ALL_OBJECTS.STATUS` for one compilation unit, or null when the name is blank.
 *
 * The compile verdict comes from here rather than from `ALL_ERRORS`: a VALID object can
 * still carry WARNING rows, and an object invalidated by a dependency change keeps
 * INVALID with no rows at all.
 */
export function buildOracleObjectStatusSql(input: { schema?: string; name: string; dictionaryType: string }): string | null {
  const name = input.name.trim();
  if (!name) return null;
  const owner = input.schema?.trim();
  const ownerPredicate = owner ? `OWNER = ${oracleStringLiteral(owner)} AND ` : "";
  return `SELECT STATUS FROM ALL_OBJECTS WHERE ${ownerPredicate}OBJECT_NAME = ${oracleStringLiteral(name)} AND OBJECT_TYPE = ${oracleStringLiteral(input.dictionaryType)}`;
}

/**
 * The `ALL_ERRORS` read-back for one object, or null when the name is blank.
 *
 * `NAME` is compared exactly, not upper-cased: the caller passes the dictionary name from
 * the tree, and upper-casing would merge an object created with a quoted lower-case name
 * with a different upper-case object.
 *
 * `objectType` narrows the read-back to one compilation unit. Without it a package body
 * look-up also returns the specification's diagnostics, whose line numbers belong to a
 * different source text.
 */
export function buildOracleCompileErrorsSql(input: { schema?: string; name: string; dictionaryType?: string }): string | null {
  const name = input.name.trim();
  if (!name) return null;
  const owner = input.schema?.trim();
  const ownerPredicate = owner ? `OWNER = ${oracleStringLiteral(owner)} AND ` : "";
  const typePredicate = input.dictionaryType ? ` AND TYPE = ${oracleStringLiteral(input.dictionaryType)}` : "";
  return `SELECT ATTRIBUTE, LINE, POSITION, TEXT FROM ALL_ERRORS WHERE ${ownerPredicate}NAME = ${oracleStringLiteral(name)}${typePredicate} ORDER BY SEQUENCE`;
}

/**
 * Renders `[attribute, line, position, text]` rows as the dialog's message body, one
 * diagnostic per line. Anything that is not such a row is skipped rather than rendered as
 * "undefined": the read-back runs through the normal query path, so an unexpected shape
 * must not turn into a misleading compile error.
 *
 * `errorsOnly` drops WARNING rows: `ALL_ERRORS` holds both, and a warning never makes a
 * compile fail.
 */
export function formatOracleCompileErrors(rows: unknown, options: { errorsOnly?: boolean } = {}): string {
  if (!Array.isArray(rows)) return "";
  const lines: string[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const attribute = String(row[0] ?? "")
      .trim()
      .toUpperCase();
    if (options.errorsOnly && attribute !== "ERROR") continue;
    const text = String(row[3] ?? "").trim();
    if (!text) continue;
    const line = row[1] === null || row[1] === undefined ? "?" : String(row[1]);
    const position = row[2] === null || row[2] === undefined ? "?" : String(row[2]);
    lines.push(`LINE ${line}, COL ${position}: ${text}`);
  }
  return lines.join("\n");
}

function oracleStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Oracle string literal with quotes doubled, for dictionary lookups built in the caller. */
export { oracleStringLiteral };
