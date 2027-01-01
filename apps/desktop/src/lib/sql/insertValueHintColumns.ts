import type { DatabaseType, SqlServerColumnMetadata } from "@/types/database";

type InsertValueHintColumn = Pick<SqlServerColumnMetadata, "name"> & Partial<Pick<SqlServerColumnMetadata, "is_identity" | "is_computed" | "is_hidden" | "generated_always_type" | "data_type" | "extra">>;

export function isSqlServerInsertableColumn(column: InsertValueHintColumn): boolean {
  // 时态列和隐藏列分别标记，旧元数据可能只有 extra 和类型名
  if (column.is_identity || column.is_computed || column.is_hidden || (column.generated_always_type ?? 0) !== 0) return false;
  if (/^\s*(?:identity|computed)\b/i.test(column.extra ?? "")) return false;
  return !/^\s*(?:timestamp|rowversion)\b/i.test(column.data_type ?? "");
}

export function insertValueHintColumnNames(databaseType: DatabaseType | undefined, columns: readonly InsertValueHintColumn[]): string[] {
  return columns.filter((column) => databaseType !== "sqlserver" || isSqlServerInsertableColumn(column)).map((column) => column.name);
}
