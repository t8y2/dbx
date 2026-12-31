import { describe, expect, it } from "vitest";
import { buildSqlSemanticModel } from "@/lib/sql/semantic/model";
import { sqlObjectNavigationContextTarget } from "@/lib/sql/sqlNavigation";
import { queryTableNavigationTargetAtSqlPosition, queryTableCandidateAtSqlPosition, normalizeLocateCandidate, queryColumnDdlTarget, queryContextObjectActions, queryContextObjectRoute, resolveQueryContextObjectTarget } from "@/lib/sql/queryCursorTableTarget";
import type { SqlCompletionTable } from "@/lib/sql/sqlCompletion";
import type { SqlObjectNavigationType } from "@/lib/sql/sqlNavigation";
import type { TreeNode } from "@/types/database";

function candidate(overrides: Partial<{ schema: string }> = {}) {
  return { connectionId: "conn-1", database: "APP", tableName: "ORDERS", ...overrides };
}

function table(name: string, schema: string | undefined, type: SqlObjectNavigationType): SqlCompletionTable {
  return { name, schema, type };
}

describe("resolveQueryContextObjectTarget", () => {
  it("uses only the selected schema's cached comment for the structure preview", () => {
    const tables = [
      { ...table("ORDERS", "OTHER", "table"), comment: "Archived orders" },
      { ...table("ORDERS", "APP", "table"), comment: "Current orders" },
    ];
    const target = resolveQueryContextObjectTarget(candidate(), tables, "APP");
    expect(target.comment).toBe("Current orders");
    expect(queryContextObjectRoute("peek-table-structure", target).payload[0]).toEqual(target);
    expect(queryContextObjectRoute("view-data", target).payload[0]).not.toHaveProperty("comment");
    expect(resolveQueryContextObjectTarget(candidate({ schema: "OTHER" }), tables, "APP").comment).toBe("Archived orders");
    expect(resolveQueryContextObjectTarget(candidate({ schema: "MISSING" }), tables, "APP").comment).toBeUndefined();
  });

  it("prefers the query tab schema over a same-named table in another schema", () => {
    // #12865: without a schema in the SQL, the first cache entry used to win and
    // a view in the current schema could be resolved as a table elsewhere.
    const target = resolveQueryContextObjectTarget(candidate(), [table("ORDERS", "OTHER", "table"), table("ORDERS", "APP", "view")], "APP");

    expect(target.type).toBe("view");
    expect(target.schema).toBe("APP");
  });

  it("keeps the first match when no preferred schema is available", () => {
    const target = resolveQueryContextObjectTarget(candidate(), [table("ORDERS", "OTHER", "table"), table("ORDERS", "APP", "view")]);

    expect(target.type).toBe("table");
    expect(target.schema).toBe("OTHER");
  });

  it("keeps an explicit schema in the SQL above the preferred schema", () => {
    const target = resolveQueryContextObjectTarget(candidate({ schema: "OTHER" }), [table("ORDERS", "APP", "view"), table("ORDERS", "OTHER", "table")], "APP");

    expect(target.type).toBe("table");
    expect(target.schema).toBe("OTHER");
  });

  it("falls back to a schema-less match and then the first match", () => {
    const schemaLess = resolveQueryContextObjectTarget(candidate(), [table("ORDERS", "OTHER", "table"), table("ORDERS", undefined, "view")], "APP");
    expect(schemaLess.type).toBe("view");
    expect(schemaLess.schema).toBeUndefined();

    const first = resolveQueryContextObjectTarget(candidate(), [table("ORDERS", "OTHER", "table")], "APP");
    expect(first.type).toBe("table");
    expect(first.schema).toBe("OTHER");
  });

  it("navigates an Oracle synonym to the object it resolves to", () => {
    const synonym: SqlCompletionTable = {
      name: "ORDERS_VIEW_SYN",
      schema: "APP",
      type: "table",
      comment: "Synonym description",
      target: { name: "ORDERS_VIEW", schema: "OTHER", type: "view" },
    };
    const target = resolveQueryContextObjectTarget({ connectionId: "conn-1", database: "APP", tableName: "ORDERS_VIEW_SYN" }, [synonym], "APP");

    expect(target).toMatchObject({ name: "ORDERS_VIEW", schema: "OTHER", type: "view" });
    expect(target.comment).toBeUndefined();
    expect(queryContextObjectActions(target.type)).toContain("edit-view");
  });

  it("exposes view actions for a view target", () => {
    expect(queryContextObjectActions("view")).toEqual(expect.arrayContaining(["edit-view", "view-source", "view-ddl"]));
    expect(queryContextObjectActions("table")).not.toContain("edit-view");
  });

  it("includes import-data for table and uncached candidates when import capability is enabled, excluding known non-table types", () => {
    expect(queryContextObjectActions("table", { canImportData: true })).toEqual(["view-data", "peek-table-structure", "edit-table-structure", "import-data", "view-ddl"]);
    expect(queryContextObjectActions(undefined, { canImportData: true })).toEqual(["view-data", "peek-table-structure", "edit-table-structure", "import-data", "view-ddl"]);
    expect(queryContextObjectActions("table", { canImportData: false })).not.toContain("import-data");
    expect(queryContextObjectActions("table")).not.toContain("import-data");
    expect(queryContextObjectActions(undefined)).not.toContain("import-data");
    for (const nonTableType of ["view", "materialized_view", "function", "procedure", "package", "sequence", "synonym", "trigger", "index"] as const) {
      expect(queryContextObjectActions(nonTableType, { canImportData: true }), String(nonTableType)).not.toContain("import-data");
    }
    const tableTarget = { name: "orders", database: "APP", schema: "PUBLIC", type: "table" as const };
    expect(queryContextObjectRoute("import-data", tableTarget)).toEqual({ event: "importTableData", payload: [tableTarget] });
  });

  it("allows import-data on an Oracle synonym that resolves to a table but not a view", () => {
    const tableSynonym: SqlCompletionTable = {
      name: "ORDERS_SYN",
      schema: "APP",
      type: "table",
      target: { name: "ORDERS", schema: "CORE", type: "table" },
    };
    const resolvedTable = resolveQueryContextObjectTarget({ connectionId: "conn-1", database: "APP", tableName: "ORDERS_SYN" }, [tableSynonym], "APP");
    expect(resolvedTable).toMatchObject({ name: "ORDERS", schema: "CORE", type: "table" });
    expect(queryContextObjectActions(resolvedTable.type, { canImportData: true })).toContain("import-data");

    const viewSynonym: SqlCompletionTable = {
      name: "ORDERS_VIEW_SYN",
      schema: "APP",
      type: "table",
      target: { name: "ORDERS_VIEW", schema: "CORE", type: "view" },
    };
    const resolvedView = resolveQueryContextObjectTarget({ connectionId: "conn-1", database: "APP", tableName: "ORDERS_VIEW_SYN" }, [viewSynonym], "APP");
    expect(queryContextObjectActions(resolvedView.type, { canImportData: true })).not.toContain("import-data");
  });
});

describe("normalizeLocateCandidate for editor context lookup", () => {
  const oracleConnection = { db_type: "oracle", username: "APP" } as const;
  const viewNode: TreeNode = { id: "conn-1:APP:__views:APP:MY_VIEW", label: "MY_VIEW", type: "view", connectionId: "conn-1", database: "APP", schema: "APP" };

  it("aligns an Oracle service-name database with the schema-keyed caches so a view resolves as a view", () => {
    // #15752: the tab database is the service name (ORCL) while the tree and
    // completion index key Oracle objects by schema (APP), so the unaligned
    // lookup missed and the context menu fell back to table-structure actions.
    const normalized = normalizeLocateCandidate({ connectionId: "conn-1", database: "ORCL", tableName: "MY_VIEW" }, [viewNode], oracleConnection);

    expect(normalized).toMatchObject({ database: "APP", schema: "APP" });
    const target = resolveQueryContextObjectTarget(normalized, [table("MY_VIEW", "APP", "view")]);
    expect(target.type).toBe("view");
    expect(queryContextObjectActions(target.type)).toContain("edit-view");
    expect(queryContextObjectActions(target.type)).not.toContain("edit-table-structure");
  });

  it("aligns a schema-qualified Oracle candidate even before the tree loads", () => {
    const normalized = normalizeLocateCandidate({ connectionId: "conn-1", database: "ORCL", schema: "APP", tableName: "MY_VIEW" }, [], oracleConnection);

    expect(normalized).toMatchObject({ database: "APP", schema: "APP" });
  });

  it("leaves non-root-schema candidates unchanged", () => {
    const mysqlCandidate = { connectionId: "conn-1", database: "shop", tableName: "orders" };

    expect(normalizeLocateCandidate(mysqlCandidate, [viewNode], { db_type: "mysql", username: "root" })).toEqual(mysqlCandidate);
  });
});

describe("queryColumnDdlTarget", () => {
  function target(marked: string) {
    const model = buildSqlSemanticModel(marked.replace("|", ""), marked.indexOf("|"), { databaseType: "postgres" });
    return queryColumnDdlTarget({ connectionId: "pg", database: "sales", databaseType: "postgres" }, model);
  }

  it.each([
    "WITH unused AS (SELECT 1) SELECT i|d FROM public.orders",
    "SELECT i|d FROM public.orders UNION ALL SELECT id FROM archive.orders",
    "SELECT id FROM archive.orders UNION ALL SELECT i|d FROM public.orders",
    "SELECT o.i|d FROM public.orders o JOIN public.customers c ON o.customer_id = c.id",
    "SELECT id FROM public.customers WHERE EXISTS (SELECT 1 FROM public.orders WHERE i|d > 0)",
  ])("resolves the physical source in the active query branch of %s", (sql) => {
    expect(target(sql)).toEqual({ name: "orders", schema: "public", database: "sales", ddlColumn: { name: "id", quoted: false } });
  });

  it.each(["WITH x AS (SELECT id FROM orders) SELECT i|d FROM x", "SELECT i|d FROM orders o JOIN customers c ON o.customer_id = c.id", "SELECT id AS order_|id FROM orders", "SELECT id FROM or|ders"])("does not guess a physical column in %s", (sql) => {
    expect(target(sql)).toBeNull();
  });
});

describe("catalog-qualified navigation", () => {
  it.each([
    ["hive", "hive"],
    ["default_catalog", undefined],
    ["internal", undefined],
  ])("opens %s.ods.users independently of the editor catalog", (catalogName, catalog) => {
    const sql = "SELECT * FROM " + catalogName + ".ods.users";
    const input = { connectionId: "c", database: "db", databaseType: "starrocks" as const, sql, position: sql.length - 2 };
    const candidate = queryTableCandidateAtSqlPosition(input)!;
    const contextTarget = resolveQueryContextObjectTarget(candidate, [{ name: "users", database: "ods", catalog }]);
    const clickTarget = queryTableNavigationTargetAtSqlPosition(input, { name: "users" });
    for (const target of [contextTarget, clickTarget]) {
      expect(sqlObjectNavigationContextTarget(target, { connectionId: "c", database: "db", catalog: "other" })).toMatchObject({ tableName: "users", catalog, database: "ods", schema: undefined });
    }
  });
});
