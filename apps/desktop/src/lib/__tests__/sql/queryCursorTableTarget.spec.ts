import { describe, expect, it } from "vitest";
import { normalizeLocateCandidate, queryContextObjectActions, queryContextObjectRoute, resolveEditorContextCandidate, resolveQueryContextObjectTarget } from "@/lib/sql/queryCursorTableTarget";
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
      target: { name: "ORDERS_VIEW", schema: "OTHER", type: "view" },
    };
    const target = resolveQueryContextObjectTarget({ connectionId: "conn-1", database: "APP", tableName: "ORDERS_VIEW_SYN" }, [synonym], "APP");

    expect(target).toMatchObject({ name: "ORDERS_VIEW", schema: "OTHER", type: "view" });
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

describe("resolveEditorContextCandidate for editor right-click", () => {
  const oracleConnection = { db_type: "oracle", username: "APP" } as const;
  const viewNode: TreeNode = { id: "conn-1:APP:__views:APP:MY_VIEW", label: "MY_VIEW", type: "view", connectionId: "conn-1", database: "APP", schema: "APP" };
  // Oracle caches hold the dictionary spelling of the schema, not the SQL qualifier casing.
  const cachedDatabases = (filter: string) => (filter.trim() && "app".includes(filter.trim().toLowerCase()) ? ["APP"] : []);

  it("re-aligns a lowercase Oracle schema after root-schema normalization (#16504)", () => {
    // The service-name tab database (ORCL) and a lowercase qualifier (app) both lose the
    // case fight: normalizeLocateCandidate copies schema verbatim into database, and the
    // completion/tree caches compare database case-sensitively. The view then resolves as
    // an unknown object and the menu offers table-structure actions.
    const candidate = resolveEditorContextCandidate({ connectionId: "conn-1", database: "ORCL", schema: "app", tableName: "MY_VIEW" }, [viewNode], oracleConnection, cachedDatabases);

    expect(candidate).toMatchObject({ database: "APP", schema: "app" });
    const target = resolveQueryContextObjectTarget(candidate, [table("MY_VIEW", "APP", "view")]);
    expect(target.type).toBe("view");
    expect(queryContextObjectActions(target.type)).toContain("edit-view");
    expect(queryContextObjectActions(target.type)).not.toContain("edit-table-structure");
  });

  it("keeps the dictionary owner spelling for a mixed-case qualifier", () => {
    const candidate = resolveEditorContextCandidate({ connectionId: "conn-1", database: "ORCL", schema: "App", tableName: "MY_VIEW" }, [viewNode], oracleConnection, cachedDatabases);

    expect(candidate).toMatchObject({ database: "APP", schema: "App" });
    expect(resolveQueryContextObjectTarget(candidate, [table("MY_VIEW", "APP", "view")]).type).toBe("view");
  });

  it("never rewrites a quoted lowercase schema onto its uppercase sibling", () => {
    const bothSchemas = (filter: string) => (filter.trim().toLowerCase() === "app" ? ["APP", "app"] : []);
    const quotedViewNode: TreeNode = { id: "conn-1:app:__views:app:my_view", label: "my_view", type: "view", connectionId: "conn-1", database: "app", schema: "app" };
    const candidate = resolveEditorContextCandidate({ connectionId: "conn-1", database: "ORCL", schema: "app", tableName: "my_view" }, [quotedViewNode], oracleConnection, bothSchemas);

    expect(candidate).toMatchObject({ database: "app", schema: "app" });
  });

  it("resolves an unqualified view through the login schema", () => {
    const candidate = resolveEditorContextCandidate({ connectionId: "conn-1", database: "ORCL", tableName: "MY_VIEW" }, [viewNode], oracleConnection, cachedDatabases);

    expect(candidate).toMatchObject({ database: "APP", schema: "APP" });
    expect(resolveQueryContextObjectTarget(candidate, [table("MY_VIEW", "APP", "view")]).type).toBe("view");
  });

  it("does not touch non-root-schema candidates", () => {
    const mysqlCandidate = { connectionId: "conn-1", database: "shop", tableName: "orders" };
    expect(resolveEditorContextCandidate(mysqlCandidate, [], { db_type: "mysql" }, cachedDatabases)).toEqual(mysqlCandidate);
  });
});
