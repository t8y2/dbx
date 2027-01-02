import { describe, expect, it } from "vitest";
import { parseDataGridWhereCondition, structuredImportColumnTypesFor } from "../dataGridWhereConditionParser";

const columns = ["task_id", "order_no", "name", "status", "amount", "created_at", "updated_at"];
function parse(where: string) {
  let seq = 0;
  const rules = parseDataGridWhereCondition(where, columns, () => `id-${(seq += 1)}`);
  return rules === null ? null : rules.map((rule, index) => ({ ...rule, id: `id-${index + 1}` }));
}

describe("parseDataGridWhereCondition (#15320)", () => {
  it("parses the issue's example into an equals rule", () => {
    expect(parse("task_id = 100234")).toEqual([{ id: "id-1", columnName: "task_id", mode: "equals", rawValue: "100234", rawEndValue: "", conjunction: "AND" }]);
  });

  it("parses AND chains of comparisons, LIKE and IS NULL", () => {
    expect(parse("task_id = 1 AND name LIKE 'x%' AND status IS NULL")).toEqual([
      { id: "id-1", columnName: "task_id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" },
      { id: "id-2", columnName: "name", mode: "begins-with", rawValue: "x", rawEndValue: "", conjunction: "AND" },
      { id: "id-3", columnName: "status", mode: "is-null", rawValue: "", rawEndValue: "", conjunction: "AND" },
    ]);
  });

  it("maps comparison operators and NOT variants", () => {
    expect(parse("amount > 10 OR amount <= 20")).toEqual([
      { id: "id-1", columnName: "amount", mode: "greater-than", rawValue: "10", rawEndValue: "", conjunction: "AND" },
      { id: "id-2", columnName: "amount", mode: "less-than-or-equal", rawValue: "20", rawEndValue: "", conjunction: "OR" },
    ]);
    expect(parse("status <> 'a' AND name NOT LIKE 'b%'")).toEqual([
      { id: "id-1", columnName: "status", mode: "not-equals", rawValue: "'a'", rawEndValue: "", conjunction: "AND" },
      // NOT LIKE 的否定必须保留模式的形状：'b%' 是不以 b 开头（not-begins-with），
      // 折叠成 contains 形的 not-like 会把 xbx 也错误排除（#15448 评审）。
      { id: "id-2", columnName: "name", mode: "not-begins-with", rawValue: "b", rawEndValue: "", conjunction: "AND" },
    ]);
    expect(parse("status IN ('a', 'b') OR status NOT IN ('c')")).toEqual([
      { id: "id-1", columnName: "status", mode: "in", rawValue: "'a', 'b'", rawEndValue: "", conjunction: "AND" },
      { id: "id-2", columnName: "status", mode: "not-in", rawValue: "'c'", rawEndValue: "", conjunction: "OR" },
    ]);
    expect(parse("status IS NOT NULL AND name = 'it''s'")).toEqual([
      { id: "id-1", columnName: "status", mode: "is-not-null", rawValue: "", rawEndValue: "", conjunction: "AND" },
      { id: "id-2", columnName: "name", mode: "equals", rawValue: "'it''s'", rawEndValue: "", conjunction: "AND" },
    ]);
  });

  it("matches columns case-insensitively and keeps typed quotes", () => {
    expect(parse("TASK_ID = 1 AND `order_no` = 'x'")).toEqual([
      { id: "id-1", columnName: "task_id", mode: "equals", rawValue: "1", rawEndValue: "", conjunction: "AND" },
      { id: "id-2", columnName: "order_no", mode: "equals", rawValue: "'x'", rawEndValue: "", conjunction: "AND" },
    ]);
  });

  it("keeps NOT LIKE negation lossless per pattern shape (#15448)", () => {
    expect(parse("name NOT LIKE '%x%'")?.[0]?.mode).toBe("not-like");
    expect(parse("name NOT LIKE 'x%'")?.[0]?.mode).toBe("not-begins-with");
    expect(parse("name NOT LIKE '%x'")?.[0]?.mode).toBe("not-ends-with");
    // 正向三形保持既有归类
    expect(parse("name LIKE '%x%'")?.[0]?.mode).toBe("like");
    expect(parse("name LIKE '%x'")?.[0]?.mode).toBe("ends-with");
    // `_` 是单字符通配符：后端会把值里的元字符转义成字面量，导入即漂移，拒绝
    expect(parse("name LIKE 'a_c%'")).toBeNull();
    expect(parse("name NOT LIKE 'a_c%'")).toBeNull();
    expect(parse("name LIKE 'a%c%'")).toBeNull();
  });

  it("imports only values the rebuilt condition reproduces unchanged (#15448)", () => {
    function parseValue(where: string) {
      const rules = parseDataGridWhereCondition(where, ["a", "b", "name"], () => "id-1");
      return rules === null ? null : rules.map((rule) => ({ columnName: rule.columnName, mode: rule.mode, rawValue: rule.rawValue }));
    }
    // 引号字符串与数字字面量：重建后逐字节相同
    expect(parseValue("a = 'x'")).toEqual([{ columnName: "a", mode: "equals", rawValue: "'x'" }]);
    expect(parseValue("a = 1")).toEqual([{ columnName: "a", mode: "equals", rawValue: "1" }]);
    expect(parseValue("a = -1.5")).toEqual([{ columnName: "a", mode: "equals", rawValue: "-1.5" }]);
    // 裸标识符是列间比较，重建会变成常量比较：拒绝导入
    expect(parseValue("a = b")).toBeNull();
    expect(parseValue("a > b")).toBeNull();
    // 关键字同样不是可无损表达的值
    expect(parseValue("a = true")).toBeNull();
    expect(parseValue("a = CURRENT_TIMESTAMP")).toBeNull();
    // IN 列表逐元素判定
    expect(parseValue("a IN ('x', 2)")).toEqual([{ columnName: "a", mode: "in", rawValue: "'x', 2" }]);
    expect(parseValue("a IN (b)")).toBeNull();
    expect(parseValue("a IN ('x', b)")).toBeNull();
  });

  it("imports PostgreSQL grid-generated LIKE SQL: %s", () => {
    for (const [where, mode, rawValue] of [
      [`"action" LIKE '%insert%' ESCAPE '~'`, "like", "insert"],
      [`"action" NOT LIKE '%insert%' ESCAPE '~'`, "not-like", "insert"],
      [`"action" LIKE '50~%%' ESCAPE '~'`, "begins-with", "50%"],
      [`"action" NOT LIKE '%a~_b~~' ESCAPE '~'`, "not-ends-with", "a_b~"],
      [`"action" LIKE '%O''Brien%' ESCAPE '~'`, "like", "O'Brien"],
      [`"action" LIKE '%insert' ESCAPE '~'`, "ends-with", "insert"],
      [`"action" NOT LIKE 'insert%' ESCAPE '~'`, "not-begins-with", "insert"],
      [`"action" ILIKE '%insert%' ESCAPE '~'`, "ilike", "insert"],
      [`"action" NOT ILIKE '%insert%' ESCAPE '~'`, "not-ilike", "insert"],
      [`"action" LIKE '%insert~_50~%~~%' ESCAPE '~'`, "like", "insert_50%~"],
      [String.raw`"action" LIKE E'%a\\b%' ESCAPE '~'`, "like", String.raw`a\b`],
      [`"action" LIKE '%%' ESCAPE '~'`, "like", "''"],
      [`"action" LIKE '%  padded  %' ESCAPE '~'`, "like", "'  padded  '"],
      [`"action" LIKE '%"quoted"%' ESCAPE '~'`, "like", `'"quoted"'`],
    ]) {
      const rules = parseDataGridWhereCondition(`(${where}) AND ("action" IS NOT NULL)`, ["action"], { databaseType: "postgres", columnTypes: ["text"] });
      expect(rules).toHaveLength(2);
      expect(rules?.[0]).toMatchObject({ columnName: "action", mode, rawValue });
    }
  });

  it("imports PostgreSQL grid casts on %s", () => {
    for (const [columnType, rawValue] of [
      ["integer", "01"],
      ["boolean", "TRUE"],
      ["uuid", "2ab"],
      [undefined, "1e2"],
    ]) {
      const where = `"value"::text LIKE '%${rawValue}%' ESCAPE '~'`;
      const rules = parseDataGridWhereCondition(where, ["value"], { databaseType: "postgres", columnTypes: [columnType] });
      expect(rules?.[0]).toMatchObject({ columnName: "value", mode: "like", rawValue });
    }
  });

  it("imports SQLite grid-generated LIKE and keeps literal wildcard characters", () => {
    const rules = parseDataGridWhereCondition(`"action" LIKE '%insert~_50~%~~%' ESCAPE '~'`, ["action"], { databaseType: "sqlite", columnTypes: ["TEXT"] });
    expect(rules?.[0]).toMatchObject({ columnName: "action", mode: "like", rawValue: "insert_50%~" });
  });

  it("keeps unsupported PostgreSQL patterns in WHERE: %s", () => {
    for (const where of [String.raw`"action" LIKE '%insert%' ESCAPE '\~'`, `"action" LIKE '%a!_%' ESCAPE '!'`, `"action" LIKE '%a_b%' ESCAPE '~'`, `"action" ILIKE 'insert%' ESCAPE '~'`, `"action"::text LIKE '%insert%' ESCAPE '~'`, String.raw`"action" LIKE E'%a\n%' ESCAPE '~'`]) {
      expect(parseDataGridWhereCondition(where, ["action"], { databaseType: "postgres", columnTypes: ["text"] })).toBeNull();
    }
  });

  it("rejects LIKE patterns the rule would reinterpret: %s", () => {
    for (const where of [String.raw`name LIKE 'abc\%'`, String.raw`name NOT LIKE 'abc\%'`, String.raw`name LIKE '%abc\\'`, "name LIKE 'abc%def'", "name LIKE ' abc%'"]) {
      expect(parseDataGridWhereCondition(where, ["name"], { databaseType: "postgres", columnTypes: ["text"] })).toBeNull();
    }
  });

  it("rejects expressions that only look like string literals: %s", () => {
    for (const where of ["name = 'a' || 'b'", "name = 'a' 'b'", "name IN ('a' || 'b', 'c')", "task_id = 1 AND name <> 'a' || 'b'"]) {
      expect(parseDataGridWhereCondition(where, ["task_id", "name"], { databaseType: "sqlite" })).toBeNull();
    }
  });

  it("treats only a standalone NOT between IS and NULL as negated (#15448)", () => {
    const withNotice = ["notice", "note"];
    function parseOn(where: string) {
      const rules = parseDataGridWhereCondition(where, withNotice, () => "id-1");
      return rules?.map((rule) => ({ columnName: rule.columnName, mode: rule.mode }));
    }
    // 列名 notice 里的 "not" 不是 IS NOT NULL 的 NOT
    expect(parseOn("notice IS NULL")).toEqual([{ columnName: "notice", mode: "is-null" }]);
    expect(parseOn("notice IS NOT NULL")).toEqual([{ columnName: "notice", mode: "is-not-null" }]);
    expect(parseOn("note IS NULL")).toEqual([{ columnName: "note", mode: "is-null" }]);
  });

  it("gates LIKE by the declared column type when types are provided (#15448)", () => {
    const typedColumns = ["name", "amount"];
    const columnTypes = ["varchar(100)", "int"];
    function parseTyped(where: string) {
      const rules = parseDataGridWhereCondition(where, typedColumns, { createId: () => "id-1", columnTypes, databaseType: "mysql" });
      return rules === null ? null : rules.map((rule) => ({ columnName: rule.columnName, mode: rule.mode }));
    }
    // 文本列：正常导入（含否定形态）
    expect(parseTyped("name LIKE 'abc%'")).toEqual([{ columnName: "name", mode: "begins-with" }]);
    expect(parseTyped("name NOT LIKE '%abc%'")).toEqual([{ columnName: "name", mode: "not-like" }]);
    expect(parseTyped("amount LIKE '1%'")).toEqual([{ columnName: "amount", mode: "begins-with" }]);
    expect(parseDataGridWhereCondition("amount LIKE '1%'", typedColumns, { columnTypes, databaseType: "postgres" })).toBeNull();
    // 非 LIKE 条件不受列类型门控影响
    expect(parseTyped("amount = 100")).toEqual([{ columnName: "amount", mode: "equals" }]);
    expect(parseTyped("amount IS NULL")).toEqual([{ columnName: "amount", mode: "is-null" }]);
    // 不传 columnTypes 时保持旧行为（无法判断类型不做门控）
    expect(parseDataGridWhereCondition("amount LIKE '1%'", typedColumns, () => "id-1")?.[0]?.mode).toBe("begins-with");
  });

  it("reimports the MySQL integer NOT LIKE contains rule with suffix %j", () => {
    for (const suffix of ["", " ESCAPE '~'"]) {
      const rules = parseDataGridWhereCondition("`id` NOT LIKE '%1%'" + suffix, ["id"], { databaseType: "mysql", columnTypes: ["int"] });
      expect(rules?.[0]).toMatchObject({ columnName: "id", mode: "not-like", rawValue: "1" });
    }
  });

  it("imports an exact MySQL pattern with an unused ESCAPE clause: %s", () => {
    for (const [where, mode] of [
      ["`id` NOT LIKE '1' ESCAPE '~'", "not-like-pattern"],
      ["`id` LIKE '1' ESCAPE '~'", "like-pattern"],
    ]) {
      const rules = parseDataGridWhereCondition(where, ["id"], { databaseType: "mysql", columnTypes: ["int"] });
      expect(rules?.[0]).toMatchObject({ columnName: "id", mode, rawValue: "1" });
    }
  });

  it("preserves the wildcard shape and literal escapes generated for MySQL", () => {
    const parsePattern = (condition: string) => parseDataGridWhereCondition(condition, ["name"], { databaseType: "mysql", columnTypes: ["varchar(100)"] })?.[0];
    expect(parsePattern("name NOT LIKE '%a~_~%~~%' ESCAPE '~'")).toMatchObject({ mode: "not-like", rawValue: "a_%~" });
    expect(parsePattern("name LIKE '%a~%' ESCAPE '~'")).toMatchObject({ mode: "ends-with", rawValue: "a%" });
    expect(parsePattern("name LIKE 'a~~%' ESCAPE '~'")).toMatchObject({ mode: "begins-with", rawValue: "a~" });
    expect(parsePattern("name NOT LIKE '%a~_%'")).toMatchObject({ mode: "not-like-pattern", rawValue: "%a~_%" });
    expect(parsePattern("name NOT LIKE '%a~_%' ESCAPE '!'")).toBeUndefined();
    expect(parsePattern("name NOT LIKE '%a~x%' ESCAPE '~'")).toBeUndefined();
    expect(parsePattern("name NOT LIKE 'a~%' ESCAPE '~'")).toBeUndefined();
    expect(parsePattern("name NOT LIKE 'a~~' ESCAPE '~'")).toBeUndefined();
    expect(parsePattern("name NOT LIKE 'a~b' ESCAPE '~'")).toBeUndefined();
  });

  it("imports an exact MySQL LIKE pattern against a numeric column", () => {
    const options = { databaseType: "mysql", columnTypes: ["int", "varchar(100)"] } as const;
    const columns = ["id", "name"];
    expect(parseDataGridWhereCondition("`id` NOT LIKE  1", columns, options)?.[0]).toMatchObject({ columnName: "id", mode: "not-like-pattern", rawValue: "1" });
    expect(parseDataGridWhereCondition("`id` LIKE '1'", columns, options)?.[0]).toMatchObject({ columnName: "id", mode: "like-pattern", rawValue: "1" });
    expect(parseDataGridWhereCondition("`id` NOT LIKE 1 AND name = 'Alice'", columns, options)).toHaveLength(2);
    expect(parseDataGridWhereCondition("`id` NOT LIKE 01", columns, options)).toBeNull();
    expect(parseDataGridWhereCondition("`id` NOT LIKE 1 + 0", columns, options)).toBeNull();
    expect(parseDataGridWhereCondition("id NOT LIKE 1", columns, { ...options, databaseType: "postgres" })).toBeNull();
  });

  it("imports complete SQL regardless of formatting: %s", () => {
    for (const [sql, columnName, mode, rawValue] of [
      ["`id` IN (\n  1,\n  11\n)", "id", "in", "1, 11"],
      ["`order id` >= 11", "order id", "greater-than-or-equal", "11"],
      ["`order id` IS NULL", "order id", "is-null", ""],
      ["`a``b` = 11", "a`b", "equals", "11"],
      ["`NOT LIKE status` NOT\n LIKE 1", "NOT LIKE status", "not-like-pattern", "1"],
    ]) {
      const columns = ["id", "order id", "a`b", "NOT LIKE status"];
      const rules = parseDataGridWhereCondition(sql, columns, { databaseType: "mysql", columnTypes: columns.map(() => "int") });
      expect(rules).toHaveLength(1);
      expect(rules?.[0]).toMatchObject({ columnName, mode, rawValue });
    }
  });

  it("keeps MySQL session-dependent double quotes in WHERE", () => {
    expect(parseDataGridWhereCondition('"order id" >= 11', ["order id"], { databaseType: "mysql", columnTypes: ["int"] })).toBeNull();
    expect(parseDataGridWhereCondition('"order id" >= 11', ["order id"], { databaseType: "postgres", columnTypes: ["int"] })?.[0]?.columnName).toBe("order id");
  });

  it("normalizes IN list separators without changing quoted commas or logical words", () => {
    expect(parse("name IN (\n 'a,b',\n 'A  AND  B',\n 'O''Brien'\n)")?.[0]?.rawValue).toBe("'a,b', 'A  AND  B', 'O''Brien'");
    expect(parse("name IN ('line\nbreak', 'other')")).toBeNull();
    expect(parse("name = 'line\nbreak'")).toBeNull();
  });

  const mysqlColumns = ["id", "name"];
  const mysqlOptions = { databaseType: "mysql", columnTypes: ["int", "varchar(100)"] } as const;

  it("reimports MySQL panel SQL %s", () => {
    for (const [sql, mode, rawValue, rawEndValue] of [
      ["`id` = 1", "equals", "1", ""],
      ["`id` <> 1", "not-equals", "1", ""],
      ["`id` > 1", "greater-than", "1", ""],
      ["`id` >= 1", "greater-than-or-equal", "1", ""],
      ["`id` < 1", "less-than", "1", ""],
      ["`id` <= 1", "less-than-or-equal", "1", ""],
      ["`id` IS NULL", "is-null", "", ""],
      ["`id` IS NOT NULL", "is-not-null", "", ""],
      ["(`name` IS NULL OR `name` = '')", "is-blank", "", ""],
      ["(`name` IS NOT NULL AND `name` <> '')", "is-not-blank", "", ""],
      ["`id` LIKE '%1%' ESCAPE '~'", "like", "1", ""],
      ["`id` NOT LIKE '%1%' ESCAPE '~'", "not-like", "1", ""],
      ["`id` LIKE '1%' ESCAPE '~'", "begins-with", "1", ""],
      ["`id` LIKE '%1' ESCAPE '~'", "ends-with", "1", ""],
      ["`id` NOT LIKE '1%' ESCAPE '~'", "not-begins-with", "1", ""],
      ["`id` NOT LIKE '%1' ESCAPE '~'", "not-ends-with", "1", ""],
      ["`id` LIKE '1_%'", "like-pattern", "1_%", ""],
      ["`name` NOT LIKE 'a%b_c'", "not-like-pattern", "a%b_c", ""],
      ["`id` IN (1, 11)", "in", "1, 11", ""],
      ["(`id` IS NULL OR `id` IN (1, 11))", "in", "NULL, 1, 11", ""],
      ["(`id` IS NOT NULL AND `id` NOT IN (1, 11))", "not-in", "1, 11", ""],
      ["`id` BETWEEN 1 AND 11", "between", "1", "11"],
      ["`id` NOT BETWEEN 1 AND 11", "not-between", "1", "11"],
      ["`name` BETWEEN 'a AND b' AND 'z'", "between", "'a AND b'", "'z'"],
      ["`name` LIKE '%O''Brien%' ESCAPE '~'", "like", "O'Brien", ""],
    ]) {
      const rules = parseDataGridWhereCondition(sql, mysqlColumns, mysqlOptions);
      expect(rules).toHaveLength(1);
      expect(rules?.[0]).toMatchObject({ mode, rawValue, rawEndValue });
    }
  });

  it("keeps range bounds and compound conditions together in a chain", () => {
    const sql = "id NOT BETWEEN 1 AND 11 AND (name IS NULL OR name IN (' Alice ', 'x')) AND id BETWEEN 12 AND 21";
    expect(parseDataGridWhereCondition(sql, mysqlColumns, mysqlOptions)?.map((rule) => rule.mode)).toEqual(["not-between", "in", "between"]);
    const orSql = "id BETWEEN 1 AND 11 OR id BETWEEN 50 AND 99";
    expect(parseDataGridWhereCondition(orSql, mysqlColumns, mysqlOptions)?.map((rule) => rule.conjunction)).toEqual(["AND", "OR"]);
  });

  it("leaves unrepresentable MySQL SQL intact: %s", () => {
    for (const sql of ["id BETWEEN 1 AND", "id BETWEEN 1 AND id", "id BETWEEN 1 + 2 AND 11", "id BETWEEN 1 AND 11 OR id = 21 AND id = 2", "id NOT IN (1, NULL)", "id IN (1, NULL)", "name NOT LIKE 'a!_%' ESCAPE '!'", String.raw`name LIKE 'a\%'`]) {
      expect(parseDataGridWhereCondition(sql, mysqlColumns, mysqlOptions)).toBeNull();
    }
  });

  it("maps selected columns to the driver-reported declared types by name (#15448)", () => {
    const resultColumns = ["id", "name", "amount"];
    const resultTypes = ["int", "varchar(100)", "decimal(10,2)"];
    expect(structuredImportColumnTypesFor(["amount", "name", "missing"], resultColumns, resultTypes)).toEqual(["decimal(10,2)", "varchar(100)", undefined]);
    expect(structuredImportColumnTypesFor(["name"], resultColumns, undefined)).toEqual([undefined]);
  });

  it("is strict about identifier case sensitivity and ambiguity (#15448)", () => {
    const cased = ["Name", "name"];
    function parseOn(list: readonly string[], where: string) {
      let seq = 0;
      const rules = parseDataGridWhereCondition(where, list, () => `id-${(seq += 1)}`);
      return rules === null ? null : rules.map((rule) => ({ mode: rule.mode, columnName: rule.columnName }));
    }
    // 带引号标识符大小写敏感：精确命中才导入，不许折叠到大小写不同的兄弟列
    expect(parseOn(cased, `"Name" = 'x'`)).toEqual([{ mode: "equals", columnName: "Name" }]);
    expect(parseOn(cased, `"NAME" = 'x'`)).toBeNull();
    expect(parseOn(cased, "`Name` = 'x'")).toEqual([{ mode: "equals", columnName: "Name" }]);
    expect(parseOn(cased, "[Name] = 'x'")).toEqual([{ mode: "equals", columnName: "Name" }]);
    // 未引号标识符不敏感匹配在 Name/name 并存时有歧义，拒绝导入
    expect(parseOn(cased, "name = 'x'")).toBeNull();
    expect(parseOn(cased, "NAME = 'x'")).toBeNull();
  });

  it("accepts the same two rules in %s", () => {
    for (const text of ["status='pending' AND amount>=100", "WHERE (status='pending' AND amount>=100)", "((`status` = 'pending') AND (`amount` >= 100))"]) {
      expect(parse(text)?.map(({ columnName, mode, rawValue }) => [columnName, mode, rawValue])).toEqual([
        ["status", "equals", "'pending'"],
        ["amount", "greater-than-or-equal", "100"],
      ]);
    }
  });

  it("preserves operator grouping and never splits inside a column name", () => {
    expect(parse("amount=1 AND (amount=2 OR amount=3)")).toBeNull();
    expect(parseDataGridWhereCondition("vendor=1 AND amount<=2", ["vendor", "amount"])?.map(({ columnName, mode }) => [columnName, mode])).toEqual([
      ["vendor", "equals"],
      ["amount", "less-than-or-equal"],
    ]);
  });

  it("leaves comparisons that would rebuild with a different literal type in WHERE", () => {
    const options = { columnTypes: ["varchar(100)", "int"], databaseType: "mysql" as const };
    expect(parseDataGridWhereCondition("name = 1", ["name", "task_id"], options)).toBeNull();
    expect(parseDataGridWhereCondition("task_id = '1'", ["name", "task_id"], options)).toBeNull();
    expect(parseDataGridWhereCondition("name IN ('pending', 1)", ["name", "task_id"], options)).toBeNull();
    expect(parseDataGridWhereCondition("name='pending' AND task_id>=1", ["name", "task_id"], options)).toHaveLength(2);
    expect(parseDataGridWhereCondition("task_id>=1", ["task_id"], { databaseType: "clickhouse", columnTypes: ["UInt64"] })).toHaveLength(1);
  });

  it("rejects anything it cannot represent conservatively", () => {
    expect(parse("")).toBeNull();
    expect(parse("   ")).toBeNull();
    expect(parse("1 = 1")).toBeNull();
    expect(parse("COUNT(*) > 1")).toBeNull();
    expect(parse("a = 1 AND (b = 2 OR c = 3)")).toBeNull();
    expect(parse("a = 1 AND b = 2 OR c = 3")).toBeNull();
    expect(parse("unknown_col = 1")).toBeNull();
    expect(parse("amount = NULL")).toBeNull();
    expect(parse("name LIKE '%x' AND 1 = 1")).toBeNull();
    expect(parse("task_id = 'a")).toBeNull();
    expect(parse("name = 1 AND unknown = 2")).toBeNull();
  });

  it("accepts a trailing semicolon-stripped condition", () => {
    expect(parse("task_id = 100234;")?.[0]?.rawValue).toBe("100234");
  });

  it.each([
    ["money", "922337203685477.5807"],
    ["smallmoney", "-214748.3648"],
  ])("reopens a SQL Server %s filter with its exact decimal value", (columnType, rawValue) => {
    const rules = parseDataGridWhereCondition(`[amount] = ${rawValue}`, ["amount"], {
      databaseType: "sqlserver",
      columnTypes: [columnType],
    });
    expect(rules).toHaveLength(1);
    expect(rules?.[0]).toMatchObject({ columnName: "amount", mode: "equals", rawValue });
  });

  it("round-trips ClickHouse toFloat32 and toBFloat16 predicates only on matching columns (#16744)", () => {
    for (const columnType of ["Float32", "Nullable(Float32)", "LowCardinality(Nullable(Float32))", "SimpleAggregateFunction(anyLast, Float32)"]) {
      const rules = parseDataGridWhereCondition("`code` = toFloat32(0.000001) AND `code` <> toFloat32(-1e-6)", ["code"], {
        databaseType: "clickhouse",
        columnTypes: [columnType],
      });
      expect(rules, columnType).toHaveLength(2);
      expect(rules?.[0], columnType).toMatchObject({ columnName: "code", mode: "equals", rawValue: "0.000001" });
      expect(rules?.[1], columnType).toMatchObject({ columnName: "code", mode: "not-equals", rawValue: "-1e-6" });
    }

    const inRules = parseDataGridWhereCondition("`code` IN (toFloat32(0.000001), toFloat32(0.2))", ["code"], {
      databaseType: "clickhouse",
      columnTypes: ["Nullable(Float32)"],
    });
    expect(inRules?.[0]).toMatchObject({ columnName: "code", mode: "in", rawValue: "0.000001, 0.2" });

    const bfloatRules = parseDataGridWhereCondition("`weight` >= toBFloat16(0.1)", ["weight"], {
      databaseType: "clickhouse",
      columnTypes: ["Nullable(BFloat16)"],
    });
    expect(bfloatRules?.[0]).toMatchObject({ columnName: "weight", mode: "greater-than-or-equal", rawValue: "0.1" });

    // Reject non-numeric operands, mismatched cast types, containers, and other dialects.
    expect(parseDataGridWhereCondition("`code` = toFloat32('0.000001')", ["code"], { databaseType: "clickhouse", columnTypes: ["Float32"] })).toBeNull();
    expect(parseDataGridWhereCondition("`code` = toFloat32(other)", ["code", "other"], { databaseType: "clickhouse", columnTypes: ["Float32", "Float32"] })).toBeNull();
    expect(parseDataGridWhereCondition("`code` = toBFloat16(0.000001)", ["code"], { databaseType: "clickhouse", columnTypes: ["Float32"] })).toBeNull();
    expect(parseDataGridWhereCondition("`code` = toFloat32(0.000001)", ["code"], { databaseType: "clickhouse", columnTypes: ["Float64"] })).toBeNull();
    expect(parseDataGridWhereCondition("`code` = toFloat32(0.000001)", ["code"], { databaseType: "clickhouse", columnTypes: ["Array(Float32)"] })).toBeNull();
    expect(parseDataGridWhereCondition("`code` = toFloat32(0.000001)", ["code"], { databaseType: "mysql", columnTypes: ["float"] })).toBeNull();
  });
});
