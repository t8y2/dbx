import { describe, expect, it } from "vitest";
import { sidebarUserAdminVisibility } from "@/lib/sidebar/sidebarUserAdminVisibility";
import type { ConnectionConfig, TreeNode } from "@/types/database";

describe("sidebar utility visibility", () => {
  it("restores utility nodes only where the connection allows them", () => {
    const nodes: TreeNode[] = [
      { id: "a-users", type: "user-admin", label: "Users", connectionId: "a" },
      { id: "b-users", type: "user-admin", label: "Users", connectionId: "b" },
      { id: "b-sql", type: "saved-sql-root", label: "Queries", connectionId: "b" },
    ];
    const config = { id: "a", show_user_admin: false } as ConnectionConfig;
    const result = sidebarUserAdminVisibility(nodes, (id) => (id === "a" ? config : undefined), [config], true);
    expect(result.nodes.map((node) => node.id)).toEqual(["b-users", "b-sql"]);
    expect([...result.hiddenNodeIds]).toEqual(["a-users"]);
  });

  it("drops retired management groups from visible and hidden cached children without mutating the source", () => {
    const utility: TreeNode = { id: "entry", type: "connection-extensions", label: "tool", connectionId: "c1", children: [{ id: "child", type: "user-admin", label: "users", connectionId: "c1" }] };
    const nodes: TreeNode[] = [{ id: "c1", type: "connection", label: "connection", children: [utility], hiddenChildren: [utility] }];
    const result = sidebarUserAdminVisibility(nodes).nodes;
    expect(result[0].children).toEqual([]);
    expect(result[0].hiddenChildren).toEqual([]);
    expect(nodes[0].children).toEqual([utility]);
  });

  it("strips saved-query shortcuts without modifying their original file nodes", () => {
    const file: TreeNode = { id: "file", type: "saved-sql-file", label: "Saved SQL", savedSqlId: "retained-file" };
    const nodes: TreeNode[] = [{ id: "DB", type: "database", label: "DB", children: [{ id: "queries", type: "saved-sql-root", label: "Queries", children: [file] }] }];
    expect(sidebarUserAdminVisibility(nodes).nodes[0].children).toEqual([]);
    expect(nodes[0].children![0].children).toEqual([file]);
    expect(file.savedSqlId).toBe("retained-file");
  });

  it("retains real PostgreSQL extensions, event triggers, tablespaces and Oracle object groups", () => {
    const nodes: TreeNode[] = ["group-extensions", "group-event-triggers", "group-tablespaces", "oracle-db-links"].map((type) => ({ id: type, connectionId: "c1", type: type as TreeNode["type"], label: type }));
    expect(sidebarUserAdminVisibility(nodes).nodes).toBe(nodes);
  });

  it("removes old ungrouped management shortcuts while preserving adjacent objects", () => {
    const nodes: TreeNode[] = ["user-admin", "xugu-user-admin", "dameng-users", "dameng-roles", "dameng-job-admin", "database-job-admin", "process-list", "server-dashboard", "table"].map((type) => ({ id: type, type: type as TreeNode["type"], label: type }));
    expect(sidebarUserAdminVisibility(nodes).nodes.map((node) => node.type)).toEqual(["table"]);
  });
});
