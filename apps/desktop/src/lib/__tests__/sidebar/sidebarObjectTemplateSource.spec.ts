import { describe, expect, it } from "vitest";
import { sidebarObjectTemplateForGroup, templateObjectSource } from "@/lib/sidebar/databaseObjectTemplates";

// #16030：从「新建存储过程 / 函数 / 触发器」打开的标签页必须带上对象身份，
// 这样保存走「写回数据库」而不是「存成 SQL 库文件」。名称必须与模板里的 SQL 一致，
// 否则保存会用错名字去建对象。
const node = (type: string, extra: Record<string, unknown> = {}) => ({ type, database: "app", schema: "app", tableName: "orders", ...extra }) as never;
const connection = (db_type: string, extra: Record<string, unknown> = {}) => ({ db_type, ...extra }) as never;

describe("template object source", () => {
  it("marks a MySQL procedure template as a procedure draft with the name inside the SQL", () => {
    const template = sidebarObjectTemplateForGroup(connection("mysql"), node("group-procedures"));
    expect(template?.sql).toContain("CREATE PROCEDURE `app`.`new_procedure`()");
    expect(templateObjectSource(template!, "app")).toEqual({ schema: "app", name: "new_procedure", objectType: "PROCEDURE" });
  });

  it("uses the matching name for MySQL functions and triggers", () => {
    const fn = sidebarObjectTemplateForGroup(connection("mysql"), node("group-functions"));
    expect(fn?.sql).toContain("CREATE FUNCTION `app`.`new_function`()");
    expect(templateObjectSource(fn!, "app")).toEqual({ schema: "app", name: "new_function", objectType: "FUNCTION" });

    const trigger = sidebarObjectTemplateForGroup(connection("mysql"), node("group-triggers"));
    expect(trigger?.sql).toContain("CREATE TRIGGER `app`.`new_trigger`");
    expect(templateObjectSource(trigger!, "app")).toEqual({ schema: "app", name: "new_trigger", objectType: "TRIGGER" });
  });

  it("marks Firebird templates with their own names", () => {
    const procedure = sidebarObjectTemplateForGroup(connection("firebird"), node("group-procedures"));
    expect(procedure?.sql).toContain('CREATE OR ALTER PROCEDURE "new_procedure"');
    expect(templateObjectSource(procedure!, "app")).toEqual({ schema: "app", name: "new_procedure", objectType: "PROCEDURE" });
  });

  it("marks the SQL Server procedure template as a procedure draft", () => {
    const template = sidebarObjectTemplateForGroup(connection("sqlserver"), node("group-procedures"));
    expect(template?.sql).toContain("CREATE PROCEDURE [app].[new_procedure]");
    expect(templateObjectSource(template!, "app")).toEqual({ schema: "app", name: "new_procedure", objectType: "PROCEDURE" });
  });

  it("marks the PostgreSQL sequence template as a sequence draft", () => {
    const template = sidebarObjectTemplateForGroup(connection("postgres"), node("schema"));
    expect(template?.sql).toContain('CREATE SEQUENCE "app".new_sequence');
    expect(templateObjectSource(template!, "app")).toEqual({ schema: "app", name: "new_sequence", objectType: "SEQUENCE" });
  });

  it("keeps the old behaviour when a template carries no object kind", () => {
    expect(templateObjectSource({ titleKey: "contextMenu.createProcedure", sql: "SELECT 1" } as never, "app")).toBeNull();
  });
});
