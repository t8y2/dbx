import { quoteOracleIdentifier } from "@/lib/database/oracleInvalidObjects";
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
