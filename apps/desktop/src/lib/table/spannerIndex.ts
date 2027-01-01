import type { QueryResult, TreeNode } from "@/types/database";

export function spannerIndexTarget(node: TreeNode) {
  const index = node.meta;
  if (node.type !== "index" || node.objectScope === "schema" || !node.connectionId || !node.database || !node.tableName || node.schema == null || node.schema.includes("/")) return;
  if (!index || !("is_primary" in index) || index.is_primary || index.constraint_backed || !index.name || index.name.toUpperCase() === "PRIMARY_KEY") return;
  if (index.index_type && !["INDEX", "LOCAL", "GLOBAL"].includes(index.index_type.toUpperCase())) return;
  return { connectionId: node.connectionId, database: node.database, schema: node.schema, table: node.tableName, name: index.name };
}

export type SpannerIndexTarget = NonNullable<ReturnType<typeof spannerIndexTarget>>;

// A foreign-key backing index can look identical to an ordinary unique index
// in JDBC metadata. Confirm ownership and kind before preparing any DDL.
export async function prepareSpannerIndexSql(target: SpannerIndexTarget, quote: string | undefined, action: "drop" | "edit", read: (sql: string) => Promise<Pick<QueryResult, "rows">>) {
  if (quote !== "`" && quote !== '"') return;
  const { schema, table, name } = target;
  if (!table || !name || name.toUpperCase() === "PRIMARY_KEY") return;
  const parts = [schema, table, name];
  if (parts.some((part) => part.includes("\\") || Array.from(part).some((ch) => ch.charCodeAt(0) < 32))) return;
  if (quote === "`" && parts.some((part) => part && !/^[A-Za-z][A-Za-z0-9_]*$/.test(part))) return;
  const literal = (part: string) => "'" + part.replaceAll("'", "''") + "'";
  // INDEX_OPTIONS is absent on older emulators and an optionless search
  // index may have no row there. Require an ordered key and exclude token
  // lists and vector keys using the columns of this exact index instead.
  const matches = "c.table_schema = i.table_schema AND c.table_name = i.table_name AND c.index_name = i.index_name";
  const result = await read(`SELECT i.index_type, i.spanner_is_managed
FROM information_schema.indexes AS i
WHERE i.table_schema = ${literal(schema)} AND i.table_name = ${literal(table)} AND i.index_name = ${literal(name)}
AND EXISTS (
  SELECT 1 FROM information_schema.index_columns AS c
  WHERE ${matches} AND c.ordinal_position = 1 AND UPPER(c.column_ordering) IN ('ASC', 'DESC')
)
AND NOT EXISTS (
  SELECT 1 FROM information_schema.index_columns AS c
  WHERE ${matches} AND (
    c.spanner_type IS NULL OR TRIM(c.spanner_type) = '' OR UPPER(c.spanner_type) LIKE '%TOKENLIST%'
    OR (c.ordinal_position IS NOT NULL AND (
      UPPER(TRIM(c.spanner_type)) LIKE 'ARRAY%' OR c.spanner_type LIKE '%[]%' OR UPPER(c.spanner_type) LIKE '%VECTOR%'
    ))
  )
)`);
  const row = result.rows[0];
  const kinds = quote === "`" ? ["INDEX"] : ["INDEX", "LOCAL", "GLOBAL"];
  if (!row || result.rows.length !== 1 || !kinds.includes(String(row[0]).toUpperCase()) || !["NO", "FALSE"].includes(String(row[1]).toUpperCase())) return;
  const identifier = (value: string) => quote + value.replaceAll(quote, quote + quote) + quote;
  const qualified = schema ? identifier(schema) + "." + identifier(name) : identifier(name);
  if (action === "drop") return `DROP INDEX ${qualified};`;
  const kind = quote === "`" ? "STORED" : "INCLUDE";
  return `ALTER INDEX ${qualified} ADD ${kind} COLUMN <column_name>;\n-- ALTER INDEX ${qualified} DROP ${kind} COLUMN <column_name>;`;
}
