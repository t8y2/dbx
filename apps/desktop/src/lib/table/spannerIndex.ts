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
  // INDEXES classifies GoogleSQL vector indexes as INDEX and PostgreSQL
  // secondary indexes as LOCAL/GLOBAL. INDEX_OPTIONS carries the specific
  // kind (VECTOR, ScaNN or SEARCH), even when the JDBC driver omits it.
  const result = await read(`SELECT i.index_type, i.spanner_is_managed
FROM information_schema.indexes AS i
WHERE i.table_schema = ${literal(schema)} AND i.table_name = ${literal(table)} AND i.index_name = ${literal(name)}
AND NOT EXISTS (
  SELECT 1 FROM information_schema.index_options AS opts
  WHERE opts.table_schema = i.table_schema AND opts.table_name = i.table_name AND opts.index_name = i.index_name
    AND (opts.index_type IS NULL OR UPPER(opts.index_type) <> 'INDEX')
)`);
  const row = result.rows[0];
  const kinds = quote === "`" ? ["INDEX"] : ["LOCAL", "GLOBAL"];
  if (!row || result.rows.length !== 1 || !kinds.includes(String(row[0]).toUpperCase()) || !["NO", "FALSE"].includes(String(row[1]).toUpperCase())) return;
  const identifier = (value: string) => quote + value.replaceAll(quote, quote + quote) + quote;
  const qualified = schema ? identifier(schema) + "." + identifier(name) : identifier(name);
  if (action === "drop") return `DROP INDEX ${qualified};`;
  const kind = quote === "`" ? "STORED" : "INCLUDE";
  return `ALTER INDEX ${qualified} ADD ${kind} COLUMN <column_name>;\n-- ALTER INDEX ${qualified} DROP ${kind} COLUMN <column_name>;`;
}
