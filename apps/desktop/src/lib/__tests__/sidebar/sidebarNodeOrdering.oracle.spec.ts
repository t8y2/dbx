import { describe, expect, it } from "vitest";
import { orderSidebarConnectionUtilitiesForDisplay, sortSidebarTreeChildrenForParent } from "@/lib/sidebar/sidebarNodeOrdering";
import { oracleSharedObjects } from "@/lib/sidebar/oracleScopedNavigation";
import type { TreeNode } from "@/types/database";

describe("Oracle sidebar ordering", () => {
  it("keeps extensions ahead of schemas in both ordering paths without moving saved queries", () => {
    const children: TreeNode[] = [
      { id: "z", type: "schema", label: "Z" },
      { id: "ext", type: "connection-extensions", label: "zzz extensions" },
      { id: "a", type: "schema", label: "A" },
      { id: "sql", type: "saved-sql-root", label: "sql" },
    ];
    const sorted = sortSidebarTreeChildrenForParent({ type: "connection" }, children, "oracle");
    expect(sorted.map((node) => node.id)).toEqual(["sql", "ext", "a", "z"]);
    const projected = orderSidebarConnectionUtilitiesForDisplay([{ id: "c", type: "connection", label: "c", children }]);
    expect(projected[0].children!.map((node) => node.id)).toEqual(["sql", "ext", "z", "a"]);
    expect(children.map((node) => node.id)).toEqual(["z", "ext", "a", "sql"]);
  });
  it("projects an already-loaded grouped connection without changing schema order, nested objects, or the live tree", () => {
    const children: TreeNode[] = [
      { id: "links", type: "oracle-db-links", label: "links" },
      { id: "z", type: "schema", label: "Z", children: [{ id: "table", type: "table", label: "table" }] },
      { id: "a", type: "schema", label: "A" },
      { id: "users", type: "user-admin", label: "users" },
      { id: "jobs", type: "database-job-admin", label: "jobs" },
      { id: "sql", type: "saved-sql-root", label: "sql" },
    ];
    const nodes: TreeNode[] = [{ id: "folder", type: "connection-group", label: "folder", children: [{ id: "c1", type: "connection", label: "c1", children }] }];
    const result = orderSidebarConnectionUtilitiesForDisplay(nodes);
    expect(result[0].children![0].children!.map((node) => node.id)).toEqual(["sql", "z", "a", "links", "jobs", "users"]);
    expect(children.map((node) => node.id)).toEqual(["links", "z", "a", "users", "jobs", "sql"]);
    expect(result[0].children![0].children![1]).toBe(children[1]);
    expect(orderSidebarConnectionUtilitiesForDisplay(result)).toBe(result);
  });
  it("shows a pinned database-links entry before an expanded schema and restores the original utility order when unpinned", () => {
    const links: TreeNode = { id: "links", type: "oracle-db-links", label: "links", pinned: true };
    const children: TreeNode[] = [{ id: "schema", type: "schema", label: "APP", isExpanded: true }, links, { id: "jobs", type: "database-job-admin", label: "jobs" }];
    const nodes: TreeNode[] = [{ id: "conn", type: "connection", label: "conn", children }];
    expect(orderSidebarConnectionUtilitiesForDisplay(nodes)[0].children?.map((node) => node.id)).toEqual(["links", "schema", "jobs"]);
    links.pinned = false;
    expect(orderSidebarConnectionUtilitiesForDisplay(nodes)).toBe(nodes);
  });

  it("keeps schemas sorted before the three connection tools after cache normalization", () => {
    const children: TreeNode[] = [
      { id: "users", type: "user-admin", label: "users" },
      { id: "jobs", type: "database-job-admin", label: "jobs" },
      { id: "z", type: "schema", label: "ZEBRA" },
      oracleSharedObjects({ id: "c1", connectionId: "c1" }, "oracle"),
      { id: "a", type: "schema", label: "ALPHA" },
    ];
    const result = sortSidebarTreeChildrenForParent({ type: "connection" }, children, "oracle");
    expect(result.map((node) => node.id)).toEqual(["a", "z", children[3].id, "jobs", "users"]);
    expect(sortSidebarTreeChildrenForParent({ type: "connection" }, result, "oracle")).toEqual(result);
  });
  it("sorts schema nodes alphabetically and places database links at the bottom", () => {
    const children: TreeNode[] = [
      { id: "c1:__oracle_db_links", label: "tree.databaseLinks", type: "oracle-db-links", connectionId: "c1" },
      { id: "c1:ZEBRA:ZEBRA", label: "ZEBRA", type: "schema", connectionId: "c1", database: "ZEBRA", schema: "ZEBRA" },
      { id: "c1:ALPHA:ALPHA", label: "ALPHA", type: "schema", connectionId: "c1", database: "ALPHA", schema: "ALPHA" },
    ];

    const result = sortSidebarTreeChildrenForParent({ type: "connection" }, children, "oracle");
    expect(result.map((node) => node.id)).toEqual(["c1:ALPHA:ALPHA", "c1:ZEBRA:ZEBRA", "c1:__oracle_db_links"]);
  });

  it("places saved queries at the top, schemas in the middle, and database links at the bottom", () => {
    const children: TreeNode[] = [
      { id: "c1:__oracle_db_links", label: "tree.databaseLinks", type: "oracle-db-links", connectionId: "c1" },
      { id: "c1:MY_SCHEMA:MY_SCHEMA", label: "MY_SCHEMA", type: "schema", connectionId: "c1", database: "MY_SCHEMA", schema: "MY_SCHEMA" },
      { id: "c1:__queries", label: "tree.queries", type: "saved-sql-root", connectionId: "c1" },
    ];

    const result = sortSidebarTreeChildrenForParent({ type: "connection" }, children, "oracle");
    expect(result.map((node) => node.id)).toEqual(["c1:__queries", "c1:MY_SCHEMA:MY_SCHEMA", "c1:__oracle_db_links"]);
  });
});
