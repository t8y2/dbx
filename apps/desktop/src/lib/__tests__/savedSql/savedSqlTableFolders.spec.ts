import { expect, it } from "vitest";
import { tableSqlFolderKey, withTableSqlFolder } from "@/lib/savedSql/savedSqlTableFolders";
import type { SavedSqlFile, SavedSqlFolder, TreeNode } from "@/types/database";

const scope = { connectionId: "pg", catalog: "main", database: "app", schema: "sales" };
const table: TreeNode = { ...scope, id: "orders", label: "orders", type: "table" };
const columns: TreeNode = { id: "columns", label: "tree.columns", type: "group-columns" };
const folders: SavedSqlFolder[] = ["orders", "monthly", "drafts"].map((name, i, names) => ({ id: name, name, parentFolderId: names[i - 1], connectionId: "pg", createdAt: "", updatedAt: "" }));
const file: SavedSqlFile = { ...scope, folderId: "drafts", id: "report", name: "report.sql", sql: "SELECT * FROM orders", createdAt: "", updatedAt: "" };

it("isolates same-name tables by connection, catalog, database, schema and actual table name", () => {
  for (const key of ["connectionId", "catalog", "database", "schema", "label"]) {
    expect(tableSqlFolderKey({ ...table, [key]: "other" })).not.toBe(tableSqlFolderKey(table));
  }
  expect(tableSqlFolderKey({ ...table, schema: "a.b", label: "c" })).not.toBe(tableSqlFolderKey({ ...table, schema: "a", label: "b.c" }));
});

it("projects the linked SQL folder only and preserves expanded children on library refresh", () => {
  const files = [file, ...Object.keys(scope).map((key) => ({ ...file, id: key, [key]: "other" }))];
  const original = JSON.stringify({ folders, files });
  const children = withTableSqlFolder(table, [columns], "orders", folders, files);
  expect(children[0]).toBe(columns);
  const root = children[1]!;
  expect(root.savedSqlFolderId).toBe("orders");
  root.isExpanded = true;
  root.children![0]!.isExpanded = true;
  const updated = withTableSqlFolder({ ...table, children }, children, "orders", folders, files);
  expect(updated).toHaveLength(2);
  expect(updated[1]!.isExpanded).toBe(true);
  expect(updated[1]!.children![0]!.isExpanded).toBe(true);
  const leaf = updated[1]!.children![0]!.children![0]!;
  expect(leaf.label).toBe("drafts");
  expect(leaf.children).toEqual([expect.objectContaining({ ...scope, savedSqlId: "report", type: "saved-sql-file" })]);
  expect(JSON.stringify({ folders, files })).toBe(original);
  expect(withTableSqlFolder(table, updated, "orders", [], files)).toEqual([columns]);
});
