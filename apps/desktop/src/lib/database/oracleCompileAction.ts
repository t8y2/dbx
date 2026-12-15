import type { DatabaseType } from "@/types/database";
import type { OracleCompileOptions } from "./oracleInvalidObjects";
import { buildOracleCompileErrorsSql, buildOracleCompileSql, buildOracleObjectStatusSql, formatOracleCompileErrors, oracleCompileStatusUnits } from "./oracleCompileSql";

/**
 * The Oracle "Compile" action, as a driver-agnostic function.
 *
 * Oracle answers `ALTER <kind> <name> COMPILE` with success even when the object is left
 * INVALID, so the DDL's own answer means nothing. What decides is `ALL_OBJECTS.STATUS`,
 * and `ALL_ERRORS` is only read to explain an INVALID verdict:
 *
 *   - a VALID object may still carry WARNING rows, which are not failures;
 *   - an object invalidated by a dependency change keeps INVALID with no rows at all;
 *   - `ALTER PACKAGE … COMPILE` reaches both the spec and the body, so both statuses and
 *     both diagnostic sets are needed.
 *
 * The statements themselves go through an injected `runQuery`, because the entry points
 * (the object browser and the sidebar tree) execute SQL through different channels: both
 * wrap the DDL in the production-safety guard, while the read-backs are deliberately
 * unguarded. Keeping that policy in the callers is what makes this whole module a pure
 * function that unit tests can drive with a fake `runQuery`.
 */

/** Which of the statements the action is asking the caller to run. */
export type OracleCompileStage = "compile" | "status" | "errors";

/** One statement handed to the caller's query channel. */
export interface OracleCompileQueryRequest {
  connectionId: string;
  database: string;
  /** Execution schema of the statement (the object's owning schema). */
  schema: string | null;
  sql: string;
  /** `compile` for the DDL, `status`/`errors` for the unguarded read-backs. */
  stage: OracleCompileStage;
}

/** The only shapes the action reads off a query result. */
export interface OracleCompileQueryResult {
  rows?: unknown;
}

/**
 * Runs one statement the action built and resolves with its result.
 *
 * Resolving `undefined` means the caller declined to execute it -- in both
 * components that is the production-safety guard refusing a write. The action
 * then reports `blocked` and stops, because claiming the compile succeeded
 * without having run it would be a lie.
 *
 * A rejection is a real failure and is reported as `failed` with the caller's own
 * message text, verbatim.
 */
export type OracleCompileRunQuery = (request: OracleCompileQueryRequest) => Promise<OracleCompileQueryResult | undefined | void>;

export interface OracleCompileActionInput {
  runQuery: OracleCompileRunQuery;
  connectionId: string;
  database: string;
  /** Which dialect's compile syntax and engine gate to use. */
  databaseType: DatabaseType;
  /** Schema the compile statement targets; also the default dictionary owner. */
  schema?: string | null;
  /**
   * Owner the read-backs filter by. Defaults to `schema`; a caller whose execution
   * schema differs from the object's owner sets it explicitly.
   */
  owner?: string | null;
  name: string;
  /** Object kind in the tree's spelling (`PROCEDURE`, `package-body`, …). */
  objectType: string;
  /** Engine-specific compile options; a trigger needs its exact-identity profile. */
  options?: OracleCompileOptions;
}

/**
 * Outcome of one Compile action.
 *
 *   - `unsupported`: the object kind is one this engine cannot recompile -- the caller
 *     only ever reaches this through a stale menu entry, so it shows nothing.
 *   - `blocked`: the caller's channel declined to run a statement (production guard).
 *     The caller has already explained itself, so it shows nothing either.
 *   - `success`: every compilation unit the statement reached is VALID. Warnings do not
 *     change this.
 *   - `invalid`: at least one unit is INVALID; `message` is `formatOracleCompileErrors`'
 *     rendering of that unit's diagnostics (empty when the dictionary kept none).
 *   - `failed`: one of the statements threw; `message` is the exception's.
 */
export type OracleCompileOutcome =
  | { status: "unsupported" }
  | { status: "blocked"; sql: string; stage: OracleCompileStage }
  | { status: "success"; sql: string }
  | { status: "invalid"; sql: string; errorsSql: string | null; message: string }
  | { status: "failed"; sql: string; stage: OracleCompileStage; message: string };

/** The object's status as the dictionary reports it, or null when it is not listed. */
function readStatus(rows: unknown): "VALID" | "INVALID" | null {
  if (!Array.isArray(rows) || rows.length === 0) return null;
  const row = rows[0];
  const value = Array.isArray(row) ? row[0] : row;
  const status = String(value ?? "")
    .trim()
    .toUpperCase();
  return status === "VALID" || status === "INVALID" ? status : null;
}

/**
 * Recompiles one Oracle object and reports the dictionary's verdict afterwards.
 *
 * Never throws: every failure becomes an outcome, so the caller decides between a
 * toast and its error dialog and stays in charge of refreshing its own view.
 */
export async function runOracleCompileAction(input: OracleCompileActionInput): Promise<OracleCompileOutcome> {
  const sql = buildOracleCompileSql({ databaseType: input.databaseType, objectType: input.objectType, schema: input.schema ?? undefined, name: input.name, options: input.options });
  if (!sql) return { status: "unsupported" };

  const compileRequest: OracleCompileQueryRequest = {
    connectionId: input.connectionId,
    database: input.database,
    schema: input.schema ?? null,
    sql,
    stage: "compile",
  };
  let executed: OracleCompileQueryResult | undefined | void;
  try {
    executed = await input.runQuery(compileRequest);
  } catch (caught) {
    return { status: "failed", sql, stage: "compile", message: describeError(caught) };
  }
  if (executed === undefined) return { status: "blocked", sql, stage: "compile" };

  const owner = input.owner ?? input.schema ?? undefined;
  const units = oracleCompileStatusUnits(input.objectType);
  const statusSqls = units.flatMap((dictionaryType) => {
    const statusSql = buildOracleObjectStatusSql({ schema: owner, name: input.name, dictionaryType });
    return statusSql ? [{ dictionaryType, statusSql }] : [];
  });
  // Without a status read-back there is nothing to judge the compile by; the DDL's own
  // answer is all the caller gets (a blank name cannot reach here).
  if (statusSqls.length === 0) return { status: "success", sql };

  const invalidUnits: { dictionaryType: string; statusSql: string }[] = [];
  for (const unit of statusSqls) {
    let status: OracleCompileQueryResult | undefined | void;
    try {
      status = await input.runQuery({ connectionId: input.connectionId, database: input.database, schema: input.schema ?? null, sql: unit.statusSql, stage: "status" });
    } catch (caught) {
      return { status: "failed", sql: unit.statusSql, stage: "status", message: describeError(caught) };
    }
    // A declined read-back is not "success": report it as blocked with the statement
    // that was refused.
    if (status === undefined) return { status: "blocked", sql: unit.statusSql, stage: "status" };
    if (readStatus(status?.rows) === "INVALID") invalidUnits.push(unit);
  }
  if (invalidUnits.length === 0) return { status: "success", sql };

  // Only now are the diagnostics worth reading, and only ERROR rows: ALL_ERRORS also
  // holds WARNING rows, which do not make a compile fail.
  const messages: string[] = [];
  let lastErrorsSql: string | null = null;
  for (const unit of invalidUnits) {
    const errorsSql = buildOracleCompileErrorsSql({ schema: owner, name: input.name, dictionaryType: unit.dictionaryType });
    if (!errorsSql) continue;
    lastErrorsSql = errorsSql;
    let errors: OracleCompileQueryResult | undefined | void;
    try {
      errors = await input.runQuery({ connectionId: input.connectionId, database: input.database, schema: input.schema ?? null, sql: errorsSql, stage: "errors" });
    } catch (caught) {
      return { status: "failed", sql: errorsSql, stage: "errors", message: describeError(caught) };
    }
    if (errors === undefined) return { status: "blocked", sql: errorsSql, stage: "errors" };
    const rendered = formatOracleCompileErrors(errors?.rows ?? [], { errorsOnly: true });
    if (rendered) messages.push(rendered);
  }
  return { status: "invalid", sql, errorsSql: lastErrorsSql, message: messages.join("\n") };
}

/** The message the entry points put into their error dialog. */
function describeError(caught: unknown): string {
  const message = (caught as { message?: unknown } | null)?.message;
  return typeof message === "string" && message.trim() !== "" ? message : String(caught);
}
