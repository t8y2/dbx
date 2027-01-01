import { describe, expect, it } from "vitest";
import { parseDataGridWhereCondition } from "../dataGridWhereConditionParser";
import { appendResultCondition, compileResultExpression } from "../dataGridResultExpression";

const columns = ["status", "amount", "name"];
const types = ["int", "decimal", "varchar"];
const rows = [
  [1, "110", "plain"],
  [1, "10", "test-1"],
  [2, "50", "test-2"],
  [1, "20", null],
];

function filtered(expression: string) {
  const match = compileResultExpression(expression, columns, types);
  expect(match).not.toBeNull();
  return rows.filter(match!);
}

describe("local result expressions", () => {
  it("runs nested AND and OR against the already loaded rows", () => {
    expect(filtered("status=1 AND (amount>100 OR name LIKE '%test%')")).toEqual(rows.slice(0, 2));
    expect(filtered("status=1 AND amount>100 OR name LIKE '%test%'")).toEqual(rows.slice(0, 3));
    expect(filtered("status=2 OR amount>=100 AND name IS NOT NULL")).toEqual([rows[0], rows[2]]);
  });

  it("honors SQL null checks, inclusive comparisons and single-character wildcards", () => {
    expect(filtered("name IS NULL")).toEqual([rows[3]]);
    expect(filtered("name NOT LIKE 'test-_'")).toEqual([rows[0]]);
    expect(filtered("name <> 'plain' AND amount <= 10")).toEqual([rows[1]]);
    expect(filtered("name LIKE 't%t-_' AND status != 1")).toEqual([rows[2]]);
  });

  it("keeps decimal and bigint precision and compares string identifiers as text", () => {
    const match = compileResultExpression("amount > 9007199254740992 AND name='001'", columns, types)!;
    expect(match([1, "9007199254740993", "001"])).toBe(true);
    expect(match([1, "9007199254740992", "001"])).toBe(false);
    expect(match([1, "9007199254740993", "1"])).toBe(false);
    expect(compileResultExpression("amount < 1.00000000000000002", columns, types)!([1, "1.00000000000000001", "a"])).toBe(true);
  });

  it("builds quoted predicates with parentheses and keeps connectors inside literals", () => {
    const first = appendResultCondition("", 'a"b', "=", "O'Brien AND (x)", "AND");
    const grouped = appendResultCondition(first, "c", "IS NULL", "", "OR");
    const expression = appendResultCondition(grouped, "d", ">=", "2", "AND");
    const match = compileResultExpression(expression, ['a"b', "c", "d"], ["text", "text", "int"])!;
    expect(match(["O'Brien AND (x)", "ok", 3])).toBe(true);
    expect(match(["O'Brien AND (x)", "ok", 1])).toBe(false);
    expect(match(["other", null, 2])).toBe(true);
    expect(match(["other", "ok", 2])).toBe(false);
  });

  it("does not fall back to lexical ordering for invalid numeric input", () => {
    expect(compileResultExpression("amount < 'abc'", columns, types)).toBeNull();
    expect(compileResultExpression("amount = ''", columns, types)).toBeNull();
    expect(filtered(appendResultCondition("WHERE status=1", "amount", ">", "20", "AND"))).toEqual([rows[0]]);
  });

  it("treats a Unicode character as one LIKE wildcard and rejects hidden columns", () => {
    expect(compileResultExpression("name LIKE 'x_y'", columns, types)!([1, 2, "x🌱y"])).toBe(true);
    expect(compileResultExpression("amount >= 1", ["status", "", "name"], types)).toBeNull();
  });

  it("matches literal path separators in typed and generated values without changing SQL import", () => {
    const path = "C:\\temp\\O'Brien AND (x)\\";
    const generated = appendResultCondition("status = 1", "name", "=", path, "AND");
    const match = compileResultExpression(generated, columns, types);
    expect(match).not.toBeNull();
    expect(match!([1, "0", path])).toBe(true);
    expect(match!([1, "0", path.replace("\\t", "\t")])).toBe(false);
    expect(match!([2, "0", path])).toBe(false);
    const typed = "name = 'C:\\temp'";
    expect(compileResultExpression(typed, columns, types)!([1, "0", "C:\\temp"])).toBe(true);
    expect(parseDataGridWhereCondition(typed, columns)).toBeNull();
    expect(parseDataGridWhereCondition("name LIKE '%\\temp%'", columns)).toBeNull();
  });

  it("keeps repeated backslashes literal in LIKE and NOT LIKE and rejects unescaped quotes", () => {
    const share = "\\\\server\\folder\\";
    const expression = appendResultCondition("", "name", "LIKE", share + "%.txt", "AND");
    const match = compileResultExpression(expression, columns, types);
    expect(match).not.toBeNull();
    expect(match!([1, "0", share + "file.txt"])).toBe(true);
    expect(match!([1, "0", share.slice(1) + "file.txt"])).toBe(false);
    expect(compileResultExpression("name NOT LIKE 'C:\\temp%'", columns, types)!([1, "0", "C:\\temp.txt"])).toBe(false);
    expect(compileResultExpression("name = 'O\\'Brien'", columns, types)).toBeNull();
    expect(compileResultExpression("name = 'a\nb'", columns, types)).toBeNull();
    expect(compileResultExpression("amount = '1\\2'", columns, types)).toBeNull();
  });

  it.each(["=", "!=", "<", ">", "<=", ">="])("never orders malformed numeric cells as text for %s", (operator) => {
    const match = compileResultExpression("amount " + operator + " 5", columns, types)!;
    for (const bad of ["N/A", "", "  ", "5 units", null, false, NaN]) expect(match([1, bad, "ok"])).toBe(false);
  });

  it("keeps quoted identifiers as text on untyped and text columns", () => {
    for (const type of [undefined, "varchar"]) {
      const match = compileResultExpression("code = '007'", ["code"], [type])!;
      expect(match([7])).toBe(false);
      expect(match(["007"])).toBe(true);
      expect(match(["7"])).toBe(false);
      expect(compileResultExpression("code > '005'", ["code"], [type])!([7])).toBe(false);
      expect(compileResultExpression("code > 5", ["code"], [type])!([7])).toBe(true);
    }
    expect(compileResultExpression("code = '007'", ["code"], ["int"])!([7])).toBe(true);
  });

  it("supports exact quoted names, empty strings and booleans", () => {
    expect(compileResultExpression("\"Name\" = '' AND active = true", ["name", "Name", "active"], ["text", "text", "boolean"])!(["x", "", true])).toBe(true);
    expect(compileResultExpression("name = 'a'", ["name", "Name"], [])).toBeNull();
    expect(compileResultExpression('"id" = 2', ["id", "id"], [])).toBeNull();
  });

  it.each(["", "unknown=1", "amount>0 OR", "(status=1", "name = 'unclosed", "name LIKE status", "status=1; SELECT 2", "name = NULL", "status = other", "amount > (SELECT 1)", "name='x' OR OR status=1", "(".repeat(100) + "status=1" + ")".repeat(100)])(
    "rejects invalid or unsupported input %s",
    (text) => {
      expect(compileResultExpression(text, columns, types)).toBeNull();
    },
  );
});

it.each(["bool", "BOOLEAN"])("compares quoted panel values on %s columns without coercing text", (type) => {
  const expression = appendResultCondition("", "active", "=", "true", "AND");
  const equals = compileResultExpression(expression, ["active"], [type])!;
  const differs = compileResultExpression("active <> 'FALSE'", ["active"], [type])!;
  expect([true, false, null].filter((value) => equals([value]))).toEqual([true]);
  expect([true, false, null].filter((value) => differs([value]))).toEqual([true]);
  const text = compileResultExpression(expression, ["active"], ["varchar"])!;
  expect(text(["true"])).toBe(true);
  expect(text([true])).toBe(false);
});
