import * as api from "@/lib/backend/api";
import type { SqlServerSecurable } from "@/types/sqlServerSecurity";
import { quoteSqlServerIdentifier, sqlServerStringLiteral } from "./sqlServerCreateScript";

const MAX_CANDIDATES = 100;

const COMMON = ["CONTROL", "TAKE OWNERSHIP", "VIEW DEFINITION"];
const TABLE = [...COMMON, "ALTER", "DELETE", "INSERT", "REFERENCES", "SELECT", "UNMASK", "UPDATE"];
const PROCEDURE = [...COMMON, "ALTER", "EXECUTE"];
const TABLE_FUNCTION = [...COMMON, "ALTER", "REFERENCES", "SELECT"];

/** SQL Server only reports the permissions of all object types together. */
const OBJECT_PERMISSIONS: Record<string, string[]> = {
  USER_TABLE: [...TABLE, "VIEW CHANGE TRACKING"],
  SYSTEM_TABLE: TABLE,
  VIEW: TABLE,
  SQL_STORED_PROCEDURE: PROCEDURE,
  CLR_STORED_PROCEDURE: PROCEDURE,
  EXTENDED_STORED_PROCEDURE: PROCEDURE,
  SQL_SCALAR_FUNCTION: [...PROCEDURE, "REFERENCES"],
  CLR_SCALAR_FUNCTION: [...PROCEDURE, "REFERENCES"],
  AGGREGATE_FUNCTION: [...PROCEDURE, "REFERENCES"],
  SQL_TABLE_VALUED_FUNCTION: TABLE_FUNCTION,
  CLR_TABLE_VALUED_FUNCTION: TABLE_FUNCTION,
  SQL_INLINE_TABLE_VALUED_FUNCTION: [...TABLE_FUNCTION, "DELETE", "INSERT", "UPDATE"],
  SEQUENCE_OBJECT: [...COMMON, "ALTER", "REFERENCES", "UPDATE"],
  SERVICE_QUEUE: [...COMMON, "ALTER", "RECEIVE", "REFERENCES", "SELECT"],
  SYNONYM: ["CONTROL", "DELETE", "EXECUTE", "INSERT", "SELECT", "TAKE OWNERSHIP", "UPDATE", "VIEW DEFINITION"],
};

const COLUMN_PERMISSIONS = new Set(["REFERENCES", "SELECT", "UPDATE"]);
const COLUMN_TYPES = new Set(["USER_TABLE", "SYSTEM_TABLE", "VIEW", "SQL_TABLE_VALUED_FUNCTION", "SQL_INLINE_TABLE_VALUED_FUNCTION", "CLR_TABLE_VALUED_FUNCTION"]);

export function sqlServerPermissionAllowsColumns(securable: SqlServerSecurable, permission: string): boolean {
  return securable.class === 1 && COLUMN_TYPES.has(securable.type_desc ?? "") && COLUMN_PERMISSIONS.has(permission);
}

/** The class name sys.fn_builtin_permissions uses, which is also the prefix in GRANT. */
export function sqlServerSecurableClass(securable: SqlServerSecurable): string {
  return securable.target ? securable.target.slice(0, securable.target.indexOf("::")) : "DATABASE";
}

export function sqlServerApplicablePermissions(known: string[], securable: SqlServerSecurable): string[] {
  const allowed = securable.class === 1 ? OBJECT_PERMISSIONS[securable.type_desc ?? ""] : undefined;
  return allowed ? known.filter((permission) => allowed.includes(permission)) : known;
}

export async function loadSqlServerPermissionNames(connectionId: string, database: string, className: string): Promise<string[]> {
  const result = await api.executeQuery(connectionId, database, `SELECT permission_name FROM sys.fn_builtin_permissions(${sqlServerStringLiteral(className)}) ORDER BY permission_name`);
  return result.rows.map((row) => String(row[0]));
}

export async function loadSqlServerColumnNames(connectionId: string, database: string, objectId: number): Promise<string[]> {
  const result = await api.executeQuery(connectionId, database, `SELECT name FROM sys.all_columns WHERE object_id = ${Math.trunc(objectId)} ORDER BY column_id`);
  return result.rows.map((row) => String(row[0]));
}

/** Securables that permissions can be granted on: the database, its schemas, user objects and user types. */
export async function searchSqlServerSecurables(connectionId: string, database: string, search: string): Promise<{ items: SqlServerSecurable[]; truncated: boolean }> {
  const sql = `SELECT TOP (${MAX_CANDIDATES + 1}) class, id, schema_name, securable_name, type_desc FROM (
SELECT 0 AS class, 0 AS id, CAST(NULL AS sysname) AS schema_name, DB_NAME() AS securable_name, N'DATABASE' AS type_desc
UNION ALL SELECT 3, schema_id, NULL, name, N'SCHEMA' FROM sys.schemas
UNION ALL SELECT 1, object_id, SCHEMA_NAME(schema_id), name, type_desc FROM sys.objects WHERE is_ms_shipped = 0 AND type IN ('U', 'V', 'P', 'PC', 'X', 'FN', 'FS', 'AF', 'IF', 'TF', 'FT', 'SO', 'SQ', 'SN')
UNION ALL SELECT 6, user_type_id, SCHEMA_NAME(schema_id), name, N'TYPE' FROM sys.types WHERE is_user_defined = 1
) x WHERE ${sqlServerStringLiteral(search)} = N'' OR CHARINDEX(${sqlServerStringLiteral(search)}, ISNULL(schema_name + N'.', N'') + securable_name COLLATE Latin1_General_CI_AS) > 0 ORDER BY class, schema_name, securable_name`;
  const { rows } = await api.executeQuery(connectionId, database, sql);
  const items = rows.slice(0, MAX_CANDIDATES).map((row): SqlServerSecurable => {
    const [id, schema, name, type] = [Number(row[1]), row[2] === null ? null : String(row[2]), String(row[3]), String(row[4])];
    const securableClass = Number(row[0]);
    const keyword = { 1: "OBJECT", 3: "SCHEMA", 6: "TYPE" }[securableClass];
    const target = keyword ? `${keyword}::${schema === null ? "" : `${quoteSqlServerIdentifier(schema)}.`}${quoteSqlServerIdentifier(name)}` : "";
    return { class: securableClass, id, class_desc: type, schema, name, type_desc: securableClass === 1 ? type : null, target, permissions: [] };
  });
  return { items, truncated: rows.length > MAX_CANDIDATES };
}
