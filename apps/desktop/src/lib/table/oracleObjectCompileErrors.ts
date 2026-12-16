import * as api from "@/lib/backend/api";
import { oracleStringLiteral } from "@/lib/database/oracleCompileSql";
import type { DatabaseType, ObjectSourceKind } from "@/types/database";

/** One row of `ALL_ERRORS`, in the shape the editor's error panel renders. */
export interface OracleObjectCompileMessage {
  attribute: string;
  line: number;
  position: number;
  text: string;
}

/**
 * `ALL_ERRORS.TYPE` is spelled with a space where the tab's kind uses an
 * underscore. Kinds Oracle keeps no stored diagnostics for return null.
 */
const ORACLE_ERROR_TYPE_BY_KIND: Partial<Record<ObjectSourceKind, string>> = {
  PACKAGE: "PACKAGE",
  PACKAGE_BODY: "PACKAGE BODY",
  PROCEDURE: "PROCEDURE",
  FUNCTION: "FUNCTION",
  TRIGGER: "TRIGGER",
  VIEW: "VIEW",
  MATERIALIZED_VIEW: "MATERIALIZED VIEW",
  TYPE: "TYPE",
  TYPE_BODY: "TYPE BODY",
};

export function oracleCompileErrorType(objectType: ObjectSourceKind): string | null {
  return ORACLE_ERROR_TYPE_BY_KIND[objectType] ?? null;
}

export function supportsOracleCompileErrors(databaseType: DatabaseType | undefined): boolean {
  return databaseType === "oracle" || databaseType === "oceanbase-oracle";
}

/**
 * Kinds whose editor already owns its diagnostics: the trigger source tab loads an
 * exact snapshot that carries `ALL_ERRORS`, and the Oracle type editor deliberately
 * opens read-only without issuing generic SQL. Reading them here as well would
 * double-report and change those editors' contract.
 */
const ORACLE_COMPILE_ERROR_READ_EXCLUSIONS: ReadonlySet<ObjectSourceKind> = new Set(["TRIGGER", "TYPE", "TYPE_BODY"]);

/** Whether opening this kind's source should read its stored diagnostics. */
export function showsStoredOracleCompileErrors(objectType: ObjectSourceKind): boolean {
  return !!oracleCompileErrorType(objectType) && !ORACLE_COMPILE_ERROR_READ_EXCLUSIONS.has(objectType);
}

/**
 * Reads the diagnostics Oracle stored the last time this object failed to
 * compile.
 *
 * The editor could only show these after *this* client ran a save: Oracle accepts
 * the DDL, marks the object INVALID, and the errors came back in the read-back.
 * An object broken earlier — by a failed compile elsewhere, or by a dependency
 * change — kept its diagnostics in the dictionary where nothing surfaced them, so
 * opening its source showed a normal editor and no hint that it does not compile.
 *
 * Filtered by `TYPE` on purpose: `PACKAGE` and `PACKAGE BODY` share a name, and a
 * spec read must not report the body's errors.
 *
 * Two predicates decide what is a diagnostic worth showing:
 *
 *   - `ATTRIBUTE = 'ERROR'`: `ALL_ERRORS` also holds WARNING rows, and a warning
 *     never makes a compile fail, so it must not be reported as one.
 *   - the `ALL_OBJECTS` status check: only an object the dictionary flags INVALID
 *     can have diagnostics that matter. Without it every Oracle source open paid a
 *     dictionary read to show nothing, and a VALID object that kept stale rows from
 *     an earlier failed compile looked broken.
 */
export async function loadOracleObjectCompileErrors(input: { connectionId: string; database: string; schema?: string | null; name: string; objectType: ObjectSourceKind }): Promise<OracleObjectCompileMessage[]> {
  const type = oracleCompileErrorType(input.objectType);
  const owner = input.schema?.trim();
  if (!type || !owner || !input.name.trim()) return [];

  const name = oracleStringLiteral(input.name);
  const ownerLiteral = oracleStringLiteral(owner);
  const typeLiteral = oracleStringLiteral(type);
  const sql = `SELECT E.LINE, E.POSITION, E.TEXT, E.ATTRIBUTE FROM ALL_ERRORS E WHERE E.OWNER = ${ownerLiteral} AND E.NAME = ${name} AND E.TYPE = ${typeLiteral} AND E.ATTRIBUTE = 'ERROR' AND EXISTS (SELECT 1 FROM ALL_OBJECTS O WHERE O.OWNER = E.OWNER AND O.OBJECT_NAME = E.NAME AND O.OBJECT_TYPE = E.TYPE AND O.STATUS = 'INVALID') ORDER BY E.SEQUENCE`;
  const result = await api.executeQuery(input.connectionId, input.database, sql, owner);
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const messages: OracleObjectCompileMessage[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 4) continue;
    const line = Number(row[0]);
    const position = Number(row[1]);
    // A diagnostic without a line number cannot be jumped to, and Oracle writes
    // those as the trailing "PL/SQL: Compilation unit analysis terminated" rows.
    if (!Number.isFinite(line) || line <= 0) continue;
    messages.push({
      attribute: String(row[3] ?? "ERROR"),
      line,
      position: Number.isFinite(position) ? position : 0,
      text: String(row[2] ?? ""),
    });
  }
  return messages;
}
