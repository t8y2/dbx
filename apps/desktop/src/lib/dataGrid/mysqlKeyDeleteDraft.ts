import { isMysqlIntegerType, parseDataGridWhereCondition } from "@/lib/dataGrid/dataGridWhereConditionParser";
import { quoteMysqlTableIdentifier } from "@/lib/table/mysqlTableEngine";
import type { DataTabTableMeta } from "@/lib/table/tableDataTabMeta";
import { isKnownBaseTableType } from "@/lib/table/tableEditing";
import type { QueryResult } from "@/types/database";

export function mysqlKeyDeleteDraft(meta: DataTabTableMeta, result: QueryResult, where: string) {
  const { database, tableName, primaryKeys, physicalPrimaryKeys, columns } = meta;
  if (!database?.trim() || !tableName.trim() || meta.catalog || (meta.schema && meta.schema !== database) || !isKnownBaseTableType(meta.tableType)) return;
  const key = primaryKeys[0];
  if (!key?.trim() || primaryKeys.length !== 1 || meta.virtualPrimaryKeys?.length || (physicalPrimaryKeys && (physicalPrimaryKeys.length !== 1 || physicalPrimaryKeys[0] !== key))) return;
  const keys = columns.filter((column) => column.is_primary_key);
  if (keys.length !== 1 || keys[0]?.name !== key || !isMysqlIntegerType(keys[0].data_type)) return;
  const index = result.columns.indexOf(key);
  if (index < 0 || result.columns.lastIndexOf(key) !== index || result.execution_error || result.truncated || !result.rows.length) return;

  // 只接受一个主键谓词。根据已验证的整数重建 SQL，不拼接输入框里的原文。
  if (!where || /;|--|#|\/\*/.test(where)) return;
  const rules = parseDataGridWhereCondition(where, [key], { databaseType: "mysql", columnTypes: [keys[0].data_type] });
  const rule = rules?.[0];
  if (!rule || rules?.length !== 1 || (rule.mode !== "equals" && rule.mode !== "in")) return;
  const values = rule.rawValue.split(",").map((value) => value.trim());
  if (values.length !== result.rows.length || values.some((value) => !/^(?:0|-?[1-9]\d{0,19})$/.test(value))) return;
  // 逐个核对当前结果，不允许分页缺行、重复键或已丢失精度的数字。
  const remaining = new Set(values);
  for (const row of result.rows) {
    const value = row[index];
    if (typeof value !== "string" && !Number.isSafeInteger(value)) return;
    if (!remaining.delete(String(value))) return;
  }
  const target = `${quoteMysqlTableIdentifier(database)}.${quoteMysqlTableIdentifier(tableName)}`;
  const predicate = values.length === 1 ? `= ${values[0]}` : `IN (${values.join(", ")})`;
  return { index, count: values.length, sql: `DELETE FROM ${target} WHERE ${quoteMysqlTableIdentifier(key)} ${predicate} LIMIT ${values.length};` };
}
