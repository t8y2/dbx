import { binaryCellBytesToHexValue, parseBinaryCellHexValue } from "./binaryCellDownload";
import type { CellValue } from "./cellValue";
import type { QueryResult } from "@/types/database";

export interface ReferencingKey {
  schema: string;
  table: string;
  constraint: string;
  columns: { parent: string; child: string; parentType?: string }[];
}

export interface ReferencingTarget extends ReferencingKey {
  indexes: number[];
}

// Escape strings explicitly even on connections with standard_conforming_strings off.
function postgresLiteral(value: string) {
  return `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
}

// Fetch all incoming keys in one catalog read, including keys in other schemas.
// Pair the two attribute arrays by position, never by column name or attnum.
export function postgresReferencingKeysSql(schema: string, table: string): string {
  // Follow only declarative partitions. Ordinary inheritance does not propagate
  // foreign keys. Reading local constraints at each level avoids cloned keys.
  return `WITH RECURSIVE referenced(oid) AS (
  SELECT parent.oid FROM pg_catalog.pg_class parent
  JOIN pg_catalog.pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
  WHERE parent_ns.nspname = ${postgresLiteral(schema)} AND parent.relname = ${postgresLiteral(table)}
  UNION
  SELECT ancestor.oid FROM referenced
  JOIN pg_catalog.pg_inherits inheritance ON inheritance.inhrelid = referenced.oid
  JOIN pg_catalog.pg_class ancestor ON ancestor.oid = inheritance.inhparent AND ancestor.relkind = 'p'
)
SELECT ns.nspname, child.relname, fk.conname, parent_col.attname AS parent_column, child_col.attname AS child_column,
       pos.i, pg_catalog.array_length(fk.conkey, 1),
       pg_catalog.format_type(COALESCE(NULLIF(parent_type.typbasetype, 0), parent_type.oid), NULL) AS parent_type
FROM referenced
JOIN pg_catalog.pg_constraint fk ON fk.confrelid = referenced.oid
JOIN pg_catalog.pg_class child ON child.oid = fk.conrelid
JOIN pg_catalog.pg_namespace ns ON ns.oid = child.relnamespace
JOIN pg_catalog.generate_series(1, 32) AS pos(i) ON pos.i <= pg_catalog.array_length(fk.conkey, 1)
JOIN pg_catalog.pg_attribute child_col ON child_col.attrelid = fk.conrelid AND child_col.attnum = fk.conkey[pos.i]
JOIN pg_catalog.pg_attribute parent_col ON parent_col.attrelid = fk.confrelid AND parent_col.attnum = fk.confkey[pos.i]
JOIN pg_catalog.pg_type parent_type ON parent_type.oid = parent_col.atttypid
WHERE fk.contype = 'f' AND fk.conislocal
ORDER BY ns.nspname, child.relname, fk.conname, pos.i`;
}

export function referencingKeys(result: Pick<QueryResult, "rows" | "truncated" | "has_more" | "execution_error">): ReferencingKey[] {
  if (result.truncated || result.has_more || result.execution_error) throw new Error("Incomplete PostgreSQL foreign key metadata");
  const groups = new Map<string, ReferencingKey & { expected: number }>();
  for (const [schema, table, constraint, parent, child, position, count, parentType] of result.rows) {
    if (typeof schema !== "string" || typeof table !== "string" || typeof constraint !== "string" || typeof parent !== "string" || typeof child !== "string") {
      throw new Error("Invalid PostgreSQL foreign key metadata");
    }
    const id = JSON.stringify([schema, table, constraint]);
    const key = groups.get(id) ?? { schema, table, constraint, columns: [], expected: Number(count) };
    key.columns.push({ parent, child, parentType: typeof parentType === "string" ? parentType : undefined });
    if (key.columns.length !== Number(position) || Number(count) !== key.expected) throw new Error("Invalid foreign key column order");
    groups.set(id, key);
  }
  return [...groups.values()].map(({ expected, ...key }) => {
    if (expected !== key.columns.length) throw new Error("Incomplete PostgreSQL foreign key metadata");
    return key;
  });
}

export function referencingTargets(keys: ReferencingKey[], sourceColumns: readonly (string | undefined)[], clicked: number, row?: readonly CellValue[]): ReferencingTarget[] {
  const column = sourceColumns[clicked];
  return keys.flatMap((key) => {
    if (!key.columns.some(({ parent }) => parent === column)) return [];
    const indexes = key.columns.map(({ parent }) => (parent === column ? clicked : sourceColumns.indexOf(parent)));
    if (indexes.includes(-1) || (row && indexes.some((index) => row[index] == null))) return [];
    return [{ ...key, indexes }];
  });
}

// Use the parent type for mixed-type comparisons, so e.g. numeric 1.50
// cannot be rounded to an integer child key. Never interpolate catalog text.
const parentCasts = new Map([
  ["numeric", "numeric"],
  ["smallint", "int2"],
  ["integer", "int4"],
  ["bigint", "int8"],
  ["real", "float4"],
  ["double precision", "float8"],
  ["date", "date"],
  ["timestamp without time zone", "timestamp"],
  ["timestamp with time zone", "timestamptz"],
]);

function referencingLiteral(value: CellValue, parentType?: string): string {
  if (parentType === "bytea") {
    const bytes = parseBinaryCellHexValue(value);
    if (!bytes) throw new Error("Invalid PostgreSQL bytea key");
    return `pg_catalog.decode('${binaryCellBytesToHexValue(bytes).slice(2)}', 'hex')`;
  }
  const literal = postgresLiteral(String(value));
  const cast = parentType && parentCasts.get(parentType);
  return cast ? `${literal}::pg_catalog.${cast}` : literal;
}

// Keep composite keys together. Independent IN predicates would match unselected pairs.
export function referencingRowsFilter(target: ReferencingTarget, rows: readonly (readonly CellValue[])[]): string | undefined {
  const tuple = (parts: string[]) => (parts.length === 1 ? parts[0] : `(${parts.join(", ")})`);
  const columns = tuple(target.columns.map(({ child }) => `"${child.replaceAll('"', '""')}"`));
  const values = new Set<string>();
  for (const row of rows) {
    if (row.length !== target.columns.length || row.some((value) => value == null)) continue;
    values.add(tuple(row.map((value, index) => referencingLiteral(value, target.columns[index].parentType))));
  }
  if (!values.size) return undefined;
  const list = [...values].join(", ");
  return values.size === 1 ? `${columns} = ${list}` : `${columns} IN (${list})`;
}
