// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import type { TreeNode } from "@/types/database";
import { refreshSidebarDatabaseAliases, saveSidebarDatabaseAlias, sidebarDatabaseAliasKey } from "../sidebarDatabaseAlias";
import { sidebarTreeSecondaryValue } from "../sidebarTreeLabel";
import { filterLocallySearchedTables, filterSidebarTree } from "../sidebarSearchTree";

afterEach(() => {
  localStorage.clear();
  refreshSidebarDatabaseAliases();
});

it("keeps searchable local notes separate for databases, tables and columns, including after reload", () => {
  const database: TreeNode = { id: "db", type: "database", label: "db", database: "db", connectionId: "c" };
  const table: TreeNode = { ...database, id: "t", type: "table", label: "invoice", tableName: "invoice", schema: "public", comment: "server comment" };
  const column: TreeNode = { ...table, id: "col", type: "column", label: "id (int)", meta: { name: "id", data_type: "int", is_nullable: false, column_default: null, is_primary_key: true, extra: "" } };
  const display = (node: TreeNode) => sidebarTreeSecondaryValue(node, (key) => key);
  for (const node of [database, table, column]) saveSidebarDatabaseAlias(sidebarDatabaseAliasKey(node)!, "local-" + node.id);
  refreshSidebarDatabaseAliases();
  expect(display(database)).toBe("local-db");
  expect(display({ ...column, label: "id (bigint)" })).toBe("local-col");
  expect(display(table)).toBe("local-t");
  expect(table.comment).toBe("server comment");
  const indexed = (query: string, exact = false) =>
    filterLocallySearchedTables([{ ...database, children: [] }], {
      enabled: true,
      queries: { db: query },
      indexedResults: {
        db: [
          { name: "invoice", table_type: "TABLE", schema: "public" },
          { name: "invoice", table_type: "TABLE", schema: "other" },
        ],
      },
      matchMode: exact ? "exact" : "contains",
    })[0].children;
  expect(indexed("local-t")?.map((entry) => entry.schema)).toEqual(["public"]);
  expect(indexed("local-col")).toHaveLength(1);
  expect(filterSidebarTree([table], "local-col", new Set())).toHaveLength(1);
  expect(filterSidebarTree([table], "local-col", new Set(), undefined, { matchMode: "exact" })).toHaveLength(0);
  expect(indexed("other.local-t")).toHaveLength(0);
  expect(indexed("local-t", true)).toHaveLength(0);
  expect(filterSidebarTree([table], "local-t", new Set())).toHaveLength(1);
  for (const other of [{ database: "other" }, { connectionId: "other" }, { schema: "other" }, { tableName: "other" }, { catalog: "other" }]) {
    expect(display({ ...column, ...other })).toBeUndefined();
  }
  saveSidebarDatabaseAlias(sidebarDatabaseAliasKey(table)!, "");
  expect(display(table)).toBeUndefined();
  expect(display(column)).toBe("local-col");
});
