import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { canViewDatabaseObjectDependencies, databaseDependencyProviderFor } from "@/lib/database/databaseObjectDependencies";
import { objectDependencyRows, objectDependencySql, objectDependencyTarget, objectRelationKinds } from "@/lib/database/objectDependencyDetails";
import { encodeSqlServerLinkedSchema } from "@/lib/database/sqlServerLinkedServers";
import type { QueryResult, TreeNode } from "@/types/database";

const view: TreeNode = { id: "v", type: "view", schema: "分析's", objectName: "v.report", label: "展示用别名" };
const details = { connectionId: "primary", database: "reports", schema: view.schema!, name: view.objectName!, objectType: "VIEW" };

describe("SQL Server object dependencies", () => {
  it("offers the same read-only query in the tree and details for local SQL objects", () => {
    const provider = databaseDependencyProviderFor("sqlserver");
    expect(provider).not.toBeNull();
    for (const type of ["table", "view", "procedure", "function"] as const) {
      const target = objectDependencyTarget({ ...details, objectType: type.toUpperCase() }, "sqlserver")!;
      expect(target.databaseType).toBe("sqlserver");
      expect(objectRelationKinds(target)).toEqual(["dependencies"]);
      expect(() => objectDependencySql(target, "ownership")).toThrow();
      const sql = provider!.buildQuery({ ...view, type });
      expect(sql).toBe(objectDependencySql(target));
      expect(sql).toContain("N'分析''s'");
      expect(sql).toContain("N'v.report'");
      expect(sql).not.toContain("展示用别名");
    }
  });

  it.each(["BASE TABLE", "BASE_TABLE"])("opens the table dependency query from SQL Server grid metadata %s", (objectType) => {
    const target = objectDependencyTarget({ ...details, objectType }, "sqlserver");
    expect(target?.objectType).toBe("TABLE");
    expect(objectDependencySql(target!)).toBe(databaseDependencyProviderFor("sqlserver")!.buildQuery({ ...view, type: "table" }));
    expect(objectDependencyTarget({ ...details, objectType, schema: "" }, "sqlserver")).toBeUndefined();
    expect(objectDependencyTarget({ ...details, objectType }, "oracle")).toBeUndefined();
  });

  it("does not route linked objects, missing owners or unsupported kinds to a local namesake", () => {
    const schema = encodeSqlServerLinkedSchema({ server: "remote", catalog: "reports", schema: "dbo" });
    for (const node of [
      { ...view, schema },
      { ...view, linkedServer: "remote" },
      { ...view, schema: "" },
      { ...view, type: "index" as const },
    ])
      expect(canViewDatabaseObjectDependencies("sqlserver", node)).toBe(false);
    expect(objectDependencyTarget({ ...details, schema }, "sqlserver")).toBeUndefined();
    expect(objectDependencyTarget({ ...details, objectType: "PACKAGE" }, "sqlserver")).toBeUndefined();
  });

  it("reads both directions by id and class without folding same-name objects, column duplicates or foreign keys together", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec(`
        ATTACH DATABASE ':memory:' AS sys;
        CREATE TABLE sys.schemas(schema_id INTEGER, name TEXT);
        CREATE TABLE sys.objects(object_id INTEGER, schema_id INTEGER, name TEXT, type TEXT, type_desc TEXT);
        CREATE TABLE sys.sql_expression_dependencies(referencing_id INTEGER, referenced_id INTEGER, referencing_class INTEGER, referenced_class INTEGER);
        CREATE TABLE sys.foreign_keys(parent_object_id INTEGER, referenced_object_id INTEGER);
        INSERT INTO sys.schemas VALUES (1,'分析''s'), (2,'sales');
        INSERT INTO sys.objects VALUES (1,1,'v.report','V','VIEW'), (2,2,'orders','U','USER_TABLE'), (3,2,'v.report','V','VIEW'),
          (4,1,'rollup','P','SQL_STORED_PROCEDURE'), (5,2,'accounts','U','USER_TABLE'), (6,1,'unused','U','USER_TABLE');
        INSERT INTO sys.sql_expression_dependencies VALUES (1,2,1,1),(1,2,1,1),(1,NULL,1,1),(3,5,1,1),(4,1,1,1),(1,5,1,6),(5,1,12,1);
        INSERT INTO sys.foreign_keys VALUES (2,5);
      `);
      function read(schema: string, name: string, objectType: string) {
        const target = objectDependencyTarget({ ...details, schema, name, objectType }, "sqlserver")!;
        // 用内存目录验证生成的查询和结果映射，SQLite字符串无需Unicode前缀。
        const statement = db.prepare(objectDependencySql(target).replace(/\bN'/g, "'"));
        const columns = statement.columns().map((column) => column.name);
        const rows = statement.all().map((row) => columns.map((column) => row[column]));
        return objectDependencyRows({ columns, rows } as QueryResult);
      }
      expect(read("分析's", "v.report", "VIEW")).toEqual([expect.objectContaining({ direction: "DEPENDS_ON", schema: "sales", name: "orders", type: "TABLE" }), expect.objectContaining({ direction: "REFERENCED_BY", schema: "分析's", name: "rollup", type: "PROCEDURE" })]);
      expect(read("sales", "orders", "TABLE")).toEqual([expect.objectContaining({ direction: "DEPENDS_ON", name: "accounts", dependencyType: "FOREIGN KEY" }), expect.objectContaining({ direction: "REFERENCED_BY", name: "v.report" })]);
      expect(read("sales", "accounts", "TABLE")).toContainEqual(expect.objectContaining({ direction: "REFERENCED_BY", name: "orders", dependencyType: "FOREIGN KEY" }));
      expect(read("分析's", "unused", "TABLE")).toEqual([]);
      expect(read("分析's", "v.report", "TABLE")).toEqual([]);
    } finally {
      db.close();
    }
  });
});
