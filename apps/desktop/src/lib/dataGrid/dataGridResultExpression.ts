import type { CellValue } from "./cellValue";
import { formatFilterRawValue, parseFilterValue } from "./dataGridColumnFilter";
import { isNumericColumnType } from "./dataGridColumnType";
import { compareResultFilterValues } from "./gridClientFilter";
import { parseResultExpression, type ResultExpression } from "./dataGridWhereConditionParser";

export const resultFilterOperators = ["=", "<>", ">", ">=", "<", "<=", "LIKE", "NOT LIKE", "IS NULL", "IS NOT NULL"] as const;
export type ResultFilterOperator = (typeof resultFilterOperators)[number];
type Matcher = (row: readonly CellValue[]) => boolean;

export function appendResultCondition(previous: string, column: string, operator: ResultFilterOperator, value: string, join: "AND" | "OR"): string {
  const name = '"' + column.replaceAll('"', '""') + '"';
  const condition = operator === "IS NULL" || operator === "IS NOT NULL" ? `${name} ${operator}` : `${name} ${operator} ${formatFilterRawValue(value, true)}`;
  const expression = previous
    .trim()
    .replace(/^WHERE(?=\s|\()/i, "")
    .trim();
  return expression ? `(${expression}) ${join} ${condition}` : condition;
}

// 逐字符处理 LIKE 的两种通配符，用户输入不作为 JavaScript 正则执行。
function matchesLike(text: string, pattern: string): boolean {
  let i = 0;
  let j = 0;
  let star = -1;
  let resume = 0;
  while (i < text.length) {
    if (pattern[j] === "%") {
      star = j++;
      resume = i;
    } else if (pattern[j] === "_") {
      i += text.codePointAt(i)! > 0xffff ? 2 : 1;
      j++;
    } else if (pattern[j] === text[i]) {
      i++;
      j++;
    } else if (star >= 0) {
      resume += text.codePointAt(resume)! > 0xffff ? 2 : 1;
      i = resume;
      j = star + 1;
    } else return false;
  }
  while (pattern[j] === "%") j++;
  return j === pattern.length;
}

export function compileResultExpression(input: string, columns: readonly string[], types: readonly (string | undefined)[]): Matcher | null {
  const parsed = parseResultExpression(input, columns, types);
  if (!parsed) return null;

  function compile(node: ResultExpression): Matcher {
    if ("groups" in node) {
      const groups = node.groups.map((group) => group.map(compile));
      return (row) => groups.some((group) => group.every((match) => match(row)));
    }
    const { columnIndex, mode, literal } = node;
    const quoted = literal.startsWith("'");
    const value = quoted ? literal.slice(1, -1).replaceAll("''", "'") : literal;
    const numeric = isNumericColumnType(types[columnIndex]);
    const booleanLiteral = !quoted && (literal === "true" || literal === "false");
    // 可视化条件会给值加引号，只采纳列类型明确的布尔转换，其他字面量保留原文。
    const typed = quoted ? parseFilterValue(literal, { data_type: types[columnIndex] ?? "" }) : undefined;
    const needle = booleanLiteral ? literal === "true" : typeof typed === "boolean" ? typed : value;
    return (row) => {
      const cell = row[columnIndex];
      if (mode === "is-null") return cell == null;
      if (mode === "is-not-null") return cell != null;
      if (cell == null) return false;
      if (mode === "like" || mode === "not-like") return matchesLike(String(cell), value) === (mode === "like");
      // 大整数和高精度小数在结果中可能是字符串，复用网格排序的精确数值比较。
      // 仅数值列或数字单元格与无引号数字的比较走数值路径，保留文本前导零。
      const numericPair = numeric || (typeof cell === "number" && !quoted && !booleanLiteral);
      if (!numericPair && (mode === "equals" || mode === "not-equals")) return (cell === needle) === (mode === "equals");
      const compared = compareResultFilterValues(cell, needle, numericPair ? "numeric" : undefined);
      if (compared === null) return false;
      switch (mode) {
        case "equals":
          return compared === 0;
        case "not-equals":
          return compared !== 0;
        case "greater-than":
          return compared > 0;
        case "greater-than-or-equal":
          return compared >= 0;
        case "less-than":
          return compared < 0;
        case "less-than-or-equal":
          return compared <= 0;
        default:
          return false;
      }
    };
  }

  return compile(parsed);
}
