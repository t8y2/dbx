import { describe, expect, it } from "vitest";
import { sidebarObjectTemplateForGroup, sidebarObjectTemplateSource, sqlServerFunctionTemplatesForGroup } from "@/lib/sidebar/databaseObjectTemplates";
import { splitSqlStatementRanges, statementRangeAtCursor } from "@/lib/sql/sqlStatementRanges";
import { routineDefinitionKind } from "@/lib/table/routineDefinitionSave";

// #16030：从「新建存储过程 / 函数 / 触发器」打开的标签页必须带上对象身份，
// 这样保存走「写回数据库」而不是「存成 SQL 库文件」。名称必须与模板里的 SQL 一致，
// 否则保存会用错名字去建对象。
//
// 身份带 `draft`：这是模板的占位名，不是库里的任何对象。保存和运行只能按「新建」处理，
// 不能按占位名去替换或删除——评审时用库里已有的 `new_procedure` 复现过它被草稿删掉。
const node = (type: string, extra: Record<string, unknown> = {}) => ({ type, database: "app", schema: "app", tableName: "orders", ...extra }) as never;
const connection = (db_type?: string, extra: Record<string, unknown> = {}) => ({ db_type, ...extra }) as never;

describe("SQL Server function templates", () => {
  const inline = "contextMenu.createInlineTableValuedFunction";
  const multiStatement = "contextMenu.createMultiStatementTableValuedFunction";
  const scalar = "contextMenu.createScalarFunction";

  it.each([
    ["group-function-kinds", [inline, multiStatement, scalar]],
    ["group-functions", [inline, multiStatement, scalar]],
    ["group-table-valued-functions", [inline, multiStatement]],
    ["group-scalar-functions", [scalar]],
    ["group-procedures", []],
  ])("offers the kinds that belong in %s", (group, titleKeys) => {
    expect(sqlServerFunctionTemplatesForGroup(connection("sqlserver"), node(group)).map((template) => template.titleKey)).toEqual(titleKeys);
  });

  it("creates the function in the folder's schema with the matching return clause", () => {
    const sql = sqlServerFunctionTemplatesForGroup(connection("sqlserver"), node("group-function-kinds", { schema: "a]b" })).map((template) => template.sql);
    expect(sql.every((text) => text.includes("\nCREATE FUNCTION [a]]b].[new_function]\n"))).toBe(true);
    expect(sql[0]).toContain("RETURNS TABLE\n");
    expect(sql[1]).toContain("RETURNS @Table_Var TABLE\n");
    expect(sql[2]).toContain("RETURNS INT\n");
  });

  it("runs and saves as one function definition from the top of the tab", () => {
    for (const { sql } of sqlServerFunctionTemplatesForGroup(connection("sqlserver"), node("group-function-kinds"))) {
      expect(statementRangeAtCursor(sql, 0, "sqlserver")?.sql).toBe(sql);
      expect(splitSqlStatementRanges(sql, "sqlserver")).toHaveLength(1);
      expect(routineDefinitionKind(sql, "sqlserver")).toBe("FUNCTION");
    }
  });

  it("offers nothing where a function cannot be created", () => {
    const group = "group-function-kinds";
    expect(sqlServerFunctionTemplatesForGroup(connection("sqlserver", { read_only: true }), node(group))).toEqual([]);
    expect(sqlServerFunctionTemplatesForGroup(connection("sqlserver"), node(group, { linkedServer: "SRV" }))).toEqual([]);
    expect(sqlServerFunctionTemplatesForGroup(connection("mysql"), node("group-functions"))).toEqual([]);
    expect(sqlServerFunctionTemplatesForGroup(undefined, node(group))).toEqual([]);
  });
});

describe("template object source", () => {
  it("marks MySQL templates as drafts named after the object inside the SQL", () => {
    const cases = [
      ["group-procedures", "CREATE PROCEDURE `app`.`new_procedure`()", "new_procedure", "PROCEDURE"],
      ["group-functions", "CREATE FUNCTION `app`.`new_function`()", "new_function", "FUNCTION"],
      ["group-triggers", "CREATE TRIGGER `app`.`new_trigger`", "new_trigger", "TRIGGER"],
    ] as const;
    for (const [group, sql, name, objectType] of cases) {
      expect(sidebarObjectTemplateForGroup(connection("mysql"), node(group))?.sql).toContain(sql);
      expect(sidebarObjectTemplateSource(connection("mysql"), node(group), "app")).toEqual({ schema: "app", name, objectType, draft: true });
    }
  });

  // 执行链路里只有 MySQL 例程与触发器有「只创建、不替换」的新建模式。下面这些模板若当成
  // 草稿保存，都会作用到用户从没选中的对象上，所以保持普通查询页、保存行为不变：
  // Firebird 模板是 CREATE OR ALTER，会替换库里同名对象；SQL Server 会把 CREATE 改成 ALTER；
  // PostgreSQL 序列没有新建语义。模板本身仍在，只是不挂对象身份。
  it.each([
    ["firebird", "group-procedures", 'CREATE OR ALTER PROCEDURE "new_procedure"'],
    ["firebird", "group-functions", 'CREATE OR ALTER FUNCTION "new_function"'],
    ["firebird", "group-triggers", 'CREATE OR ALTER TRIGGER "new_trigger"'],
    ["sqlserver", "group-procedures", "CREATE PROCEDURE [app].[new_procedure]"],
    ["postgres", "schema", 'CREATE SEQUENCE "app".new_sequence'],
  ])("leaves the %s %s template on the old save path", (dbType, group, sql) => {
    expect(sidebarObjectTemplateForGroup(connection(dbType), node(group))?.sql).toContain(sql);
    expect(sidebarObjectTemplateSource(connection(dbType), node(group), "app")).toBeNull();
  });

  // 逐个来源分类，而不是只测有草稿的那一格：没有模板的节点类型、模板之外的其他 MySQL
  // 驱动配置、以及根本没有连接，都不产出草稿。
  it("classifies every template source", () => {
    const groups = ["group-procedures", "group-functions", "group-triggers", "group-sequences", "group-tables", "schema"];
    const sources: [string | undefined, Record<string, unknown>, string[]][] = [
      ["mysql", {}, ["group-procedures", "group-functions", "group-triggers"]],
      ["mysql", { driver_profile: "custom_mysql" }, ["group-procedures", "group-functions", "group-triggers"]],
      ["mysql", { driver_profile: "mariadb" }, []],
      ["firebird", {}, []],
      ["sqlserver", {}, []],
      ["postgres", {}, []],
      ["oracle", {}, []],
      [undefined, {}, []],
    ];
    for (const [dbType, extra, drafting] of sources) {
      for (const group of groups) {
        const source = sidebarObjectTemplateSource(connection(dbType, extra), node(group));
        expect(source?.draft, `${dbType} ${group}`).toBe(drafting.includes(group) ? true : undefined);
        if (!drafting.includes(group)) expect(source).toBeNull();
      }
    }
  });
});
