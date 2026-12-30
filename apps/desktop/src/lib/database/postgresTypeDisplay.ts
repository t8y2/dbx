import type { DatabaseType } from "@/types/database";

/**
 * PostgreSQL-compatible engines whose column metadata is reported with
 * `pg_catalog.format_type()` spellings (`bigint`, `character varying`, ...).
 * Query results are reported with `pg_type.typname` spellings (`int8`,
 * `varchar`, ...), so the two used to surface side by side in type labels
 * (#15861). GaussDB is excluded because its M-compatibility profile maps types
 * to MySQL-style names on purpose, and Redshift keeps its information_schema
 * spelling on its own catalog.
 */
const POSTGRES_DISPLAY_TYPE_DATABASES: ReadonlySet<DatabaseType> = new Set<DatabaseType>(["postgres", "opengauss", "kingbase", "highgo", "uxdb", "vastbase", "gbase8c"]);

/** Canonical (format_type) base names that differ from their pg_type.typname. */
const POSTGRES_UDT_TYPE_NAMES: Readonly<Record<string, string>> = {
  bigint: "int8",
  integer: "int4",
  smallint: "int2",
  "character varying": "varchar",
  character: "bpchar",
  boolean: "bool",
  "double precision": "float8",
  real: "float4",
  "bit varying": "varbit",
};

export function isPostgresDisplayTypeDatabase(databaseType: DatabaseType | string | null | undefined): boolean {
  return !!databaseType && POSTGRES_DISPLAY_TYPE_DATABASES.has(databaseType as DatabaseType);
}

/**
 * Rewrite a `format_type()` spelling to the `pg_type.typname` (udt_name)
 * spelling PostgreSQL users expect, e.g. `character varying(64)` → `varchar(64)`
 * and `integer[]` → `int4[]`. Modifiers and array suffixes are preserved;
 * unknown names (user types, domains, enums) come back unchanged.
 */
export function postgresUdtTypeName(dataType: string): string {
  const trimmed = dataType.trim();
  if (!trimmed) return dataType;

  const array = /^(.*?)((?:\s*\[\s*\])+)$/.exec(trimmed);
  if (array) return `${postgresUdtTypeName(array[1]!.trim())}${array[2]!.replace(/\s+/g, "")}`;

  // `timestamp(3) without time zone` / `time with time zone` and friends carry
  // the zone words outside the parenthesized precision.
  const temporal = /^(timestamp|time)(\(\s*\d+\s*\))?\s+(with|without)\s+time\s+zone$/i.exec(trimmed);
  if (temporal) {
    const withZone = temporal[3]!.toLowerCase() === "with";
    const base = temporal[1]!.toLowerCase() === "time" ? (withZone ? "timetz" : "time") : withZone ? "timestamptz" : "timestamp";
    return `${base}${(temporal[2] ?? "").replace(/\s+/g, "")}`;
  }

  const modifier = /^(.*?)(\(\s*[^)]*\))$/.exec(trimmed);
  const base = (modifier?.[1] ?? trimmed).trim().toLowerCase();
  const udt = POSTGRES_UDT_TYPE_NAMES[base];
  return udt ? `${udt}${modifier?.[2] ?? ""}` : dataType;
}

/**
 * Display-only normalization for user-facing type labels. Drivers keep their
 * canonical `data_type` strings for editing, filtering, SQL generation and
 * cross-database type matching; only the human-readable copy is rewritten here.
 */
export function displayColumnDataType(databaseType: DatabaseType | string | null | undefined, dataType: string): string {
  // GaussDB M mode deliberately uses MySQL names. Share only the varchar alias.
  if (databaseType === "gaussdb") return dataType.replace(/^character\s+varying(?=\s*(?:\(|\[|$))/i, "varchar");
  return isPostgresDisplayTypeDatabase(databaseType) ? postgresUdtTypeName(dataType) : dataType;
}
