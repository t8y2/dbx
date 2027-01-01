import type { DatabaseType } from "@/types/database";
import { isNumericLiteral } from "@/lib/dataGrid/dataGridColumnFilter";
import { isNumericColumnType } from "@/lib/dataGrid/dataGridColumnType";
import { sqlParameterLiteral, type SqlParameterInput } from "./sqlParameters";

export const SQL_RESULT_LIST_LIMIT = 1000;

export interface SqlResultList {
  column: string;
  items: SqlParameterInput[];
}

export function createSqlResultList(column: string, values: unknown[], dataType?: string): SqlResultList | undefined {
  if (!values.length || values.length > SQL_RESULT_LIST_LIMIT) return;
  const numeric = isNumericColumnType(dataType);
  const items: SqlParameterInput[] = [];
  let length = 0;
  for (const value of values) {
    if (value === null) {
      items.push({ kind: "null", value: "NULL" });
    } else if (typeof value === "number") {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return;
      items.push({ kind: "number", value: String(value) });
    } else if (typeof value === "string") {
      length += value.length;
      // 反斜杠的解释取决于目标会话的转义模式，无法跨连接确认时不生成字面量。
      if (length > 65536 || value.includes("\0") || value.includes("\\") || (numeric && !isNumericLiteral(value))) return;
      items.push({ kind: numeric ? "number" : "string", value });
    } else {
      return;
    }
  }
  return { column, items };
}

export function resultListLiteral(list: SqlResultList, databaseType?: DatabaseType): SqlParameterInput {
  const values = list.items.map((item) => {
    const literal = sqlParameterLiteral(item);
    return databaseType === "sqlserver" && item.kind === "string" ? "N" + literal : literal;
  });
  return { kind: "raw", value: values.join(", ") };
}
