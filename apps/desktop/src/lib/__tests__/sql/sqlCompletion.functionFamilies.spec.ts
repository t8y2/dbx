import { describe, expect, it } from "vitest";
import { buildSqlCompletionItems, getSqlFunctionSignatureHelp } from "@/lib/sql/sqlCompletion";
import type { DatabaseType } from "@/types/database";

/** 在 `SELECT xxx` 后触发补全，返回候选项；`prefix` 通常取函数名去掉最后一个字符 */
function completionItems(prefix: string, databaseType: DatabaseType) {
  const sql = `SELECT ${prefix}`;
  return buildSqlCompletionItems(sql, sql.length, { databaseType, tables: [], columnsByTable: new Map() });
}

function functionItem(name: string, databaseType: DatabaseType) {
  return completionItems(name.slice(0, -1), databaseType).find((item) => item.label === name);
}

function functionLabels(databaseType: DatabaseType): string[] {
  return completionItems("", databaseType)
    .filter((item) => item.type === "function")
    .map((item) => item.label);
}

const ORACLE_FAMILY: DatabaseType[] = ["oracle", "oceanbase-oracle", "dameng", "yashandb", "oscar", "xugu"];
const POSTGRES_FAMILY: DatabaseType[] = ["postgres", "redshift", "kingbase", "highgo", "uxdb", "vastbase", "gaussdb", "opengauss", "sundb"];
const HIVE_SPARK_FAMILY: DatabaseType[] = ["hive", "spark", "databricks", "impala", "transwarp", "kyuubi", "argo"];

describe("SQL function completion across dialects", () => {
  it.each(ORACLE_FAMILY)("offers Oracle built-in functions for %s", (databaseType) => {
    expect(functionItem("NVL", databaseType)).toMatchObject({ type: "function", apply: expect.stringContaining("NVL(") });
    expect(functionItem("TO_CHAR", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("DECODE", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("ADD_MONTHS", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("LISTAGG", databaseType)).toMatchObject({ type: "function" });
  });

  it.each(["oracle", "dameng"])("inserts Oracle syntax-sensitive functions through their templates for %s", (databaseType) => {
    expect(functionItem("EXTRACT", databaseType)?.apply).toBe("EXTRACT(${unit} FROM ${datetime})");
    expect(functionItem("LISTAGG", databaseType)?.apply).toContain("WITHIN GROUP (ORDER BY ${order_by})");
  });

  it("offers signature help for Oracle-only functions", () => {
    const sql = "SELECT TO_CHAR(";
    expect(getSqlFunctionSignatureHelp(sql, sql.length, "oracle")).not.toBeNull();
    expect(getSqlFunctionSignatureHelp(sql, sql.length, "mysql")).toBeNull();
  });

  it.each(POSTGRES_FAMILY)("offers PostgreSQL family functions for %s", (databaseType) => {
    expect(functionItem("DATE_TRUNC", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("SPLIT_PART", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("ARRAY_LENGTH", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("REGEXP_REPLACE", databaseType)).toMatchObject({ type: "function" });
  });

  it("inserts PostgreSQL syntax-sensitive functions through their templates", () => {
    expect(functionItem("POSITION", "postgres")?.apply).toBe("POSITION(${substring} IN ${string})");
    expect(functionItem("PERCENTILE_CONT", "kingbase")?.apply).toContain("WITHIN GROUP (ORDER BY ${expression})");
  });

  it("offers DuckDB list and date functions on top of the PostgreSQL baseline", () => {
    expect(functionItem("STRFTIME", "duckdb")).toMatchObject({ type: "function" });
    expect(functionItem("LIST_VALUE", "duckdb")).toMatchObject({ type: "function", apply: expect.stringContaining("LIST_VALUE(") });
    expect(functionItem("STRING_SPLIT", "duckdb")).toMatchObject({ type: "function" });
    // DuckDB 复用 PG 的语法模板
    expect(functionItem("POSITION", "duckdb")?.apply).toBe("POSITION(${substring} IN ${string})");
    // PG 基线函数同样可用
    expect(functionItem("DATE_TRUNC", "duckdb")).toMatchObject({ type: "function" });
  });

  it.each(HIVE_SPARK_FAMILY)("offers Hive/Spark family functions for %s", (databaseType) => {
    expect(functionItem("GET_JSON_OBJECT", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("COLLECT_LIST", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("EXPLODE", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("EXTRACT", databaseType)?.apply).toBe("EXTRACT(${field} FROM ${source})");
  });

  it.each(["trino", "prestosql"])("offers Trino/Presto functions for %s", (databaseType) => {
    expect(functionItem("DATE_DIFF", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("REGEXP_EXTRACT", databaseType)).toMatchObject({ type: "function" });
    expect(functionItem("ARRAY_JOIN", databaseType)).toMatchObject({ type: "function" });
  });

  it("shares the MySQL function table with MySQL-compatible engines", () => {
    expect(functionItem("DATE_FORMAT", "goldendb")).toMatchObject({ type: "function" });
    expect(functionItem("GROUP_CONCAT", "goldendb")).toMatchObject({ type: "function" });
    expect(functionItem("IFNULL", "goldendb")).toMatchObject({ type: "function" });
    expect(functionItem("DATE_FORMAT", "gbase")).toMatchObject({ type: "function" });
    expect(functionItem("DATE_ADD", "gbase")).toMatchObject({ type: "function" });
  });

  it("inserts MySQL syntax-sensitive functions through their templates", () => {
    expect(functionItem("DATE_ADD", "mysql")?.apply).toBe("DATE_ADD(${date}, INTERVAL ${expr} ${unit})");
    expect(functionItem("DATE_SUB", "mysql")?.apply).toBe("DATE_SUB(${date}, INTERVAL ${expr} ${unit})");
    expect(functionItem("ADDDATE", "mysql")?.apply).toBe("ADDDATE(${date}, INTERVAL ${expr} ${unit})");
    expect(functionItem("POSITION", "mysql")?.apply).toBe("POSITION(${substring} IN ${string})");
    expect(functionItem("EXTRACT", "mysql")?.apply).toBe("EXTRACT(${unit} FROM ${date})");
    expect(functionItem("TIMESTAMPADD", "mysql")).toMatchObject({ type: "function" });
    expect(functionItem("REGEXP_LIKE", "mysql")).toMatchObject({ type: "function" });
  });

  it("keeps dialect-specific functions out of other dialects", () => {
    const mysqlFunctions = functionLabels("mysql");
    expect(mysqlFunctions).not.toContain("NVL");
    expect(mysqlFunctions).not.toContain("TO_CHAR");
    expect(mysqlFunctions).not.toContain("DATE_TRUNC");
    expect(mysqlFunctions).not.toContain("GET_JSON_OBJECT");
    expect(mysqlFunctions).not.toContain("SUBSTRING_REGEXPR");
    expect(mysqlFunctions).not.toContain("DAYS_BETWEEN");

    const oracleFunctions = functionLabels("oracle");
    expect(oracleFunctions).not.toContain("IFNULL");
    expect(oracleFunctions).not.toContain("DATE_FORMAT");
    expect(oracleFunctions).not.toContain("GROUP_CONCAT");
    expect(oracleFunctions).not.toContain("STRFTIME");
    expect(oracleFunctions).not.toContain("SUBSTRING_REGEXPR");

    const postgresFunctions = functionLabels("postgres");
    expect(postgresFunctions).not.toContain("NVL");
    expect(postgresFunctions).not.toContain("IFNULL");
    expect(postgresFunctions).not.toContain("GET_JSON_OBJECT");
    expect(postgresFunctions).not.toContain("SUBSTRING_REGEXPR");

    const trinoFunctions = functionLabels("trino");
    expect(trinoFunctions).not.toContain("NVL");
    expect(trinoFunctions).not.toContain("GET_JSON_OBJECT");

    const saphanaFunctions = functionLabels("saphana");
    expect(saphanaFunctions).not.toContain("NVL");
    expect(saphanaFunctions).not.toContain("DATE_FORMAT");
    expect(saphanaFunctions).not.toContain("GROUP_CONCAT");
    expect(saphanaFunctions).not.toContain("GET_JSON_OBJECT");
  });

  it("offers SAP HANA built-in functions and regex/SQL templates (#16951)", () => {
    expect(functionItem("SUBSTRING_REGEXPR", "saphana")).toMatchObject({
      type: "function",
      apply: "SUBSTRING_REGEXPR(${pattern} IN ${string})",
    });
    expect(functionItem("LOCATE_REGEXPR", "saphana")).toMatchObject({
      type: "function",
      apply: "LOCATE_REGEXPR(${pattern} IN ${string})",
    });
    expect(functionItem("OCCURRENCES_REGEXPR", "saphana")).toMatchObject({
      type: "function",
      apply: "OCCURRENCES_REGEXPR(${pattern} IN ${string})",
    });
    expect(functionItem("REPLACE_REGEXPR", "saphana")).toMatchObject({
      type: "function",
      apply: "REPLACE_REGEXPR(${pattern} IN ${string} WITH ${replacement})",
    });
    expect(functionItem("EXTRACT", "saphana")?.apply).toBe("EXTRACT(${datetime_part} FROM ${datetime})");
    expect(functionItem("PERCENTILE_CONT", "saphana")?.apply).toBe("PERCENTILE_CONT(${fraction}) WITHIN GROUP (ORDER BY ${expression})");

    for (const name of ["ADD_DAYS", "DAYS_BETWEEN", "WORKDAYS_BETWEEN", "SUBSTR_AFTER", "SUBSTR_BEFORE", "CONCAT_NAZ", "MAP", "NDIV0", "TO_NVARCHAR", "TO_SECONDDATE", "STRING_AGG", "HASH_SHA256", "UTCTOLOCAL", "JSON_VALUE"]) {
      expect(functionItem(name, "saphana"), name).toMatchObject({ type: "function", apply: expect.stringContaining(`${name}(`) });
    }

    const lowerItems = buildSqlCompletionItems("SELECT substring_reg", "SELECT substring_reg".length, {
      databaseType: "saphana",
      tables: [],
      columnsByTable: new Map(),
      keywordCase: "lower",
      functionCase: "lower",
    });
    expect(lowerItems.find((item) => item.label === "substring_regexpr")?.apply).toBe("substring_regexpr(${pattern} in ${string})");

    const noParamsItems = buildSqlCompletionItems("SELECT SUBSTRING_REG", "SELECT SUBSTRING_REG".length, {
      databaseType: "saphana",
      tables: [],
      columnsByTable: new Map(),
      functionCompletionIncludeParams: false,
    });
    expect(noParamsItems.find((item) => item.label === "SUBSTRING_REGEXPR")?.apply).toBe("SUBSTRING_REGEXPR(${})");

    const callSql = "SELECT SUBSTRING_REGEXPR(";
    expect(getSqlFunctionSignatureHelp(callSql, callSql.length, "saphana")?.parameters).toEqual(["pattern IN string"]);
    expect(getSqlFunctionSignatureHelp(callSql, callSql.length, "mysql")).toBeNull();

    const sysValueItems = buildSqlCompletionItems("SELECT CURRENT_UTC", "SELECT CURRENT_UTC".length, {
      databaseType: "saphana",
      tables: [],
      columnsByTable: new Map(),
    });
    const utcTs = sysValueItems.find((item) => item.label === "CURRENT_UTCTIMESTAMP");
    expect(utcTs).toMatchObject({ type: "keyword" });
    expect((utcTs?.apply ?? utcTs?.label ?? "").includes("(")).toBe(false);
  });

  it("offers MySQL 8 window, JSON, and common functions (#16951)", () => {
    const cumeItems = completionItems("CUME_D", "mysql");
    expect(cumeItems.find((item) => item.label === "CUME_DIST")).toMatchObject({
      type: "function",
      detail: "window function",
      apply: "CUME_DIST() OVER (PARTITION BY ${col} ORDER BY ${col})",
    });
    expect(completionItems("PERCENT_R", "mysql").find((item) => item.label === "PERCENT_RANK")).toMatchObject({
      type: "function",
      detail: "window function",
      apply: "PERCENT_RANK() OVER (PARTITION BY ${col} ORDER BY ${col})",
    });
    expect(completionItems("NTH_V", "mysql").find((item) => item.label === "NTH_VALUE")).toMatchObject({
      type: "function",
      detail: "window function",
      apply: "NTH_VALUE(${expr}, ${n}) OVER (PARTITION BY ${col} ORDER BY ${col})",
    });
    expect(completionItems("CUME_D", "saphana").find((item) => item.label === "CUME_DIST")?.apply).toBe("CUME_DIST() OVER (PARTITION BY ${col} ORDER BY ${col})");

    const nthCall = "SELECT NTH_VALUE(salary, ";
    expect(getSqlFunctionSignatureHelp(nthCall, nthCall.length, "mysql")).toMatchObject({
      name: "NTH_VALUE",
      parameters: ["expr", "n"],
      activeParameter: 1,
    });

    for (const name of [
      "JSON_VALUE",
      "JSON_ARRAYAGG",
      "JSON_OBJECTAGG",
      "JSON_MERGE_PATCH",
      "JSON_OVERLAPS",
      "JSON_PRETTY",
      "JSON_SCHEMA_VALID",
      "JSON_SEARCH",
      "JSON_VALID",
      "ANY_VALUE",
      "GROUPING",
      "UUID_TO_BIN",
      "BIN_TO_UUID",
      "TO_BASE64",
      "FROM_BASE64",
      "ORD",
      "CRC32",
      "STDDEV_SAMP",
      "FORMAT",
      "SPACE",
    ]) {
      expect(functionItem(name, "mysql"), name).toMatchObject({ type: "function", apply: expect.stringContaining(`${name}(`) });
    }
  });

  it.each(["saphana", "mysql"] as const)("offers table-valued JSON_TABLE template in FROM/JOIN contexts for %s (#16951)", (databaseType) => {
    for (const sql of ["SELECT * FROM json_t", "SELECT * FROM users JOIN json_t", "SELECT * FROM users, json_t"]) {
      const items = buildSqlCompletionItems(sql, sql.length, { databaseType, tables: [], columnsByTable: new Map() });
      expect(
        items.find((item) => item.label === "JSON_TABLE"),
        sql,
      ).toMatchObject({
        type: "function",
        detail: "JSON to relational rows",
        apply: "JSON_TABLE(${expr}, ${path} COLUMNS (${column} ${type} PATH ${column_path}))",
      });
    }

    const lowerItems = buildSqlCompletionItems("SELECT * FROM json_t", "SELECT * FROM json_t".length, {
      databaseType,
      tables: [],
      columnsByTable: new Map(),
      keywordCase: "lower",
      functionCase: "lower",
    });
    expect(lowerItems.find((item) => item.label === "json_table")?.apply).toBe("json_table(${expr}, ${path} columns (${column} ${type} path ${column_path}))");

    const noParamsItems = buildSqlCompletionItems("SELECT * FROM json_t", "SELECT * FROM json_t".length, {
      databaseType,
      tables: [],
      columnsByTable: new Map(),
      functionCompletionIncludeParams: false,
    });
    expect(noParamsItems.find((item) => item.label === "JSON_TABLE")?.apply).toBe("JSON_TABLE(${})");

    const beforeParen = "SELECT * FROM json_t()";
    const beforeParenItems = buildSqlCompletionItems(beforeParen, "SELECT * FROM json_t".length, {
      databaseType,
      tables: [],
      columnsByTable: new Map(),
    });
    expect(beforeParenItems.find((item) => item.label === "JSON_TABLE")?.apply).toBe("JSON_TABLE");

    const emptyFromItems = buildSqlCompletionItems("SELECT * FROM ", "SELECT * FROM ".length, {
      databaseType,
      tables: [{ name: "orders", type: "table" }],
      columnsByTable: new Map(),
    });
    expect(emptyFromItems.findIndex((item) => item.label === "orders")).toBeLessThan(emptyFromItems.findIndex((item) => item.label === "JSON_TABLE"));

    // Only offered in unqualified SELECT FROM/JOIN row-source slots
    for (const nonFromSql of ["SELECT json_t", "SELECT * FROM mydb.json_t", "UPDATE json_t", "DELETE FROM json_t"]) {
      const items = buildSqlCompletionItems(nonFromSql, nonFromSql.length, { databaseType, tables: [], columnsByTable: new Map() });
      expect(
        items.some((item) => item.label === "JSON_TABLE"),
        nonFromSql,
      ).toBe(false);
    }

    const sigSql = "SELECT * FROM JSON_TABLE(doc, ";
    expect(getSqlFunctionSignatureHelp(sigSql, sigSql.length, databaseType)).toMatchObject({
      name: "JSON_TABLE",
      activeParameter: 1,
    });
  });

  it("does not expose MySQL/HANA JSON_TABLE in FROM for PostgreSQL", () => {
    const items = buildSqlCompletionItems("SELECT * FROM json_t", "SELECT * FROM json_t".length, {
      databaseType: "postgres",
      tables: [],
      columnsByTable: new Map(),
    });
    expect(items.some((item) => item.label === "JSON_TABLE")).toBe(false);
  });
});

describe("functionCompletionIncludeParams setting", () => {
  it("includes parameter placeholders by default and when explicitly true", () => {
    const itemsDefault = buildSqlCompletionItems("SELECT COUN", 11, { databaseType: "postgres", tables: [], columnsByTable: new Map() });
    const countDefault = itemsDefault.find((item) => item.label === "COUNT");
    expect(countDefault?.apply).toBe("COUNT(${expression})");

    const itemsTrue = buildSqlCompletionItems("SELECT COUN", 11, { databaseType: "postgres", tables: [], columnsByTable: new Map(), functionCompletionIncludeParams: true });
    const countTrue = itemsTrue.find((item) => item.label === "COUNT");
    expect(countTrue?.apply).toBe("COUNT(${expression})");
  });

  it("omits parameter placeholders and places cursor inside parentheses when false", () => {
    const items = buildSqlCompletionItems("SELECT COUN", 11, { databaseType: "postgres", tables: [], columnsByTable: new Map(), functionCompletionIncludeParams: false });
    const count = items.find((item) => item.label === "COUNT");
    expect(count?.apply).toBe("COUNT(${})");
  });

  it("omits parameter placeholders for templated functions when false", () => {
    const itemsWith = buildSqlCompletionItems("SELECT POSI", 11, { databaseType: "postgres", tables: [], columnsByTable: new Map(), functionCompletionIncludeParams: true });
    expect(itemsWith.find((item) => item.label === "POSITION")?.apply).toBe("POSITION(${substring} IN ${string})");

    const itemsWithout = buildSqlCompletionItems("SELECT POSI", 11, { databaseType: "postgres", tables: [], columnsByTable: new Map(), functionCompletionIncludeParams: false });
    expect(itemsWithout.find((item) => item.label === "POSITION")?.apply).toBe("POSITION(${})");
  });

  it("omits partition/order by parameter examples for window functions when false", () => {
    const itemsWith = buildSqlCompletionItems("SELECT ROW_", 11, { databaseType: "postgres", tables: [], columnsByTable: new Map(), functionCompletionIncludeParams: true });
    expect(itemsWith.find((item) => item.label === "ROW_NUMBER")?.apply).toBe("ROW_NUMBER() OVER (PARTITION BY ${col} ORDER BY ${col})");

    const itemsWithout = buildSqlCompletionItems("SELECT ROW_", 11, { databaseType: "postgres", tables: [], columnsByTable: new Map(), functionCompletionIncludeParams: false });
    expect(itemsWithout.find((item) => item.label === "ROW_NUMBER")?.apply).toBe("ROW_NUMBER() OVER (${})");
  });

  it("supports user routine completion without parameter placeholders", () => {
    const routineObject = {
      name: "calculate_total",
      type: "function" as const,
      signature: "p_price numeric, p_qty int",
    };
    const itemsWith = buildSqlCompletionItems("SELECT calc", 11, {
      databaseType: "postgres",
      tables: [],
      columnsByTable: new Map(),
      objects: [routineObject],
      functionCompletionIncludeParams: true,
    });
    expect(itemsWith.find((item) => item.label === "calculate_total")?.apply).toBe("calculate_total(${1:p_price numeric}, ${2:p_qty int})");

    const itemsWithout = buildSqlCompletionItems("SELECT calc", 11, {
      databaseType: "postgres",
      tables: [],
      columnsByTable: new Map(),
      objects: [routineObject],
      functionCompletionIncludeParams: false,
    });
    expect(itemsWithout.find((item) => item.label === "calculate_total")?.apply).toBe("calculate_total(${})");
  });
});

describe("custom SQL function signatures", () => {
  const customFunctions = new Map<DatabaseType, Map<string, string[]>>([
    [
      "mysql",
      new Map([
        ["JSON_SCORE", ["doc", "path"]],
        ["JSON_EXTRACT", ["payload", "key"]],
        ["JSON_EMPTY", []],
      ]),
    ],
  ]);
  function items(sql: string, databaseType: DatabaseType = "mysql", includeParams = true) {
    const cursor = sql.indexOf("|");
    return buildSqlCompletionItems(sql.replace("|", ""), cursor, { tables: [], columnsByTable: new Map(), databaseType, customFunctions, functionCompletionIncludeParams: includeParams });
  }

  it("offers custom functions only in their SQL context without changing built-in defaults", () => {
    expect(items("SELECT JSON_SCO|")).toContainEqual(expect.objectContaining({ label: "JSON_SCORE", apply: "JSON_SCORE(${doc}, ${path})" }));
    expect(items("SELECT JSON_SCO|", "postgres").some((item) => item.label === "JSON_SCORE")).toBe(false);
    expect(items("SELECT 'JSON_SCO|'")).toEqual([]);
    expect(items("SELECT JSON_SCO|(", "mysql").find((item) => item.label === "JSON_SCORE")?.apply).toBe("JSON_SCORE");
    expect(items("SELECT JSON_SCO|", "mysql", false).find((item) => item.label === "JSON_SCORE")?.apply).toBe("JSON_SCORE(${})");
    expect(items("SELECT JSON_EMP|").find((item) => item.label === "JSON_EMPTY")?.apply).toBe("JSON_EMPTY()");
    expect(functionItem("JSON_SCORE", "mysql")).toBeUndefined();
  });

  it("uses a single matching signature in the list and tracks the current argument", () => {
    expect(items("SELECT JSON_EXTR|").filter((item) => item.label === "JSON_EXTRACT")).toMatchObject([{ apply: "JSON_EXTRACT(${payload}, ${key})" }]);
    const sql = "SELECT JSON_EXTRACT(COALESCE(a, b), ";
    expect(getSqlFunctionSignatureHelp(sql, sql.length, "mysql", undefined, { customFunctions })).toMatchObject({ signature: "JSON_EXTRACT(payload, key)", activeParameter: 1 });
    expect(getSqlFunctionSignatureHelp(sql, sql.length, "mysql")?.parameters).not.toEqual(["payload", "key"]);
  });
});
