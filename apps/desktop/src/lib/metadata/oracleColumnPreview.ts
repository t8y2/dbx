import { executeQuery, getColumns } from "@/lib/backend/api";
import { quoteOracleIdentifier, quoteOracleLiteral } from "@/lib/database/oracleInvalidObjects";
import { createColumnDrafts } from "@/lib/table/tableStructureEditorState";
import type { ColumnInfo } from "@/types/database";

export function oracleColumnPreview(owner: string, table: string, columns: ColumnInfo[]): string | null {
  if (
    !owner ||
    !table ||
    !columns.length ||
    columns.some((column) => !column.name || !column.data_type.trim() || (column.resolved_schema && column.resolved_schema !== owner) || (column.resolved_table && column.resolved_table !== table) || (column.resolved_object_type && column.resolved_object_type.toUpperCase() !== "TABLE"))
  )
    return null;

  const fields = createColumnDrafts(columns, "oracle").map((column, index) => {
    const fallback = columns[index].column_default?.trim();
    return `  ${quoteOracleIdentifier(column.name)} ${column.dataType}${fallback ? " DEFAULT " + fallback : ""}${column.isNullable ? "" : " NOT NULL"}`;
  });
  // 字段元数据无法还原完整表定义，复制出的每行都保留注释，避免误执行。
  const sql = `CREATE TABLE ${quoteOracleIdentifier(owner)}.${quoteOracleIdentifier(table)} (\n${fields.join(",\n")}\n);`;
  return sql
    .split(/\r\n?|\n/)
    .map((line) => "-- " + line)
    .join("\n");
}

export async function loadOracleColumnPreview(connectionId: string, database: string, owner: string, name: string, catalog: string | undefined, isCurrent: () => boolean) {
  // 精确字段接口可能不返回对象种类，先确认唯一的表身份，避免将视图或同义词显示为表。
  const candidates = (value: string) => (/^[a-zA-Z][a-zA-Z0-9_$#]*$/.test(value) && value.toUpperCase() !== value ? [value, value.toUpperCase()] : [value]);
  const owners = candidates(owner);
  const names = candidates(name);
  const sql = `SELECT OWNER, OBJECT_NAME, OBJECT_TYPE FROM SYS.ALL_OBJECTS
    WHERE OWNER IN (${owners.map(quoteOracleLiteral).join(", ")})
      AND OBJECT_NAME IN (${names.map(quoteOracleLiteral).join(", ")})
      AND OBJECT_TYPE IN ('TABLE','VIEW','MATERIALIZED VIEW','SYNONYM')
      AND SUBOBJECT_NAME IS NULL`;
  const result = await executeQuery(connectionId, database, sql, undefined, undefined, { maxRows: 2 });
  if (!isCurrent() || result.execution_error || result.truncated || result.has_more || result.rows.length !== 1) return null;
  const [schema, table, kind] = result.rows[0];
  if (kind !== "TABLE" || typeof schema !== "string" || typeof table !== "string" || !owners.includes(schema) || !names.includes(table)) return null;
  const exact = schema !== schema.trim().toUpperCase() || table !== table.trim().toUpperCase();
  const columns = exact ? await getColumns(connectionId, database, schema, table, catalog, undefined, undefined, true) : await getColumns(connectionId, database, schema, table, catalog);
  return oracleColumnPreview(schema, table, columns);
}
