import { describe, expect, it } from "vitest";
import { sidebarTreeSecondaryValue, sidebarTreeObjectCountText } from "@/lib/sidebar/sidebarTreeLabel";
import { projectRelationalNavigationGroups, type RelationalNavigationSource } from "@/lib/sidebar/relationalNavigationTree";
import { oracleNavigationAuxiliaryText } from "@/lib/sidebar/oracleObjectNavigation";
import type { PartitionInfo, TreeNode } from "@/types/database";

const source = (name: string, shared = false): RelationalNavigationSource => ({
  name,
  shared,
  node: {
    id: `${name}-tables`,
    type: "group-tables",
    label: "tree.tables",
    connectionId: "c",
    database: "db",
    schema: shared ? undefined : name,
    objectCount: 1,
    children: [{ id: `${name}-L`, type: "table", label: "L", connectionId: "c", database: "db", schema: shared ? undefined : name }],
  },
});
const project = (sources: RelationalNavigationSource[], overrides: Partial<Parameters<typeof projectRelationalNavigationGroups>[0]> = {}) =>
  projectRelationalNavigationGroups({ container: { connectionId: "c", database: "db", kind: "schema" }, selection: { kind: "all" }, sources, discoveryComplete: true, isLoaded: () => true, expandedIds: new Set(), ...overrides });

describe("relational navigation projection", () => {
  it("leaves unknown, loading or paged counts blank and only confirms an actual zero", () => {
    const node = source("A").node;
    expect(sidebarTreeObjectCountText({ ...node, objectCount: undefined })).toBe("");
    expect(sidebarTreeObjectCountText({ ...node, isLoading: true })).toBe("");
    expect(sidebarTreeObjectCountText({ ...node, objectCount: 0 })).toBe("0");
    expect(sidebarTreeObjectCountText({ ...node, children: [{ id: "more", type: "load-more", label: "more" }] })).toBe("");
    expect(sidebarTreeObjectCountText({ ...node, hiddenChildren: [{ id: "more", type: "load-more", label: "more" }] })).toBe("");
  });
  it("keeps partition estimates and owner details in sidebar labels", () => {
    const metadata: PartitionInfo = { name: "p0", position: 1, value: "10", partition_type: "RANGE", partition_key: "id", estimated_rows: 0 };
    const partition: TreeNode = { id: "p0", type: "partition", label: "p0", meta: metadata };
    const translate = (key: string, values?: Record<string, number>) => (key === "grid.rowsCount" ? `${values?.count} rows` : key);

    expect(sidebarTreeSecondaryValue(partition, translate, "mysql")).toBe("~0 rows");
    expect(sidebarTreeSecondaryValue({ ...partition, relationalNavigationOwner: "sales" }, translate, "mysql")).toBe("sales · ~0 rows");
    expect(sidebarTreeSecondaryValue({ ...partition, meta: { ...metadata, estimated_rows: null } }, translate, "mysql")).toBeUndefined();
  });
  it("merges same-name objects without changing executable identities or mutating sources", () => {
    const sources = [source("A"), source("B"), source("PUBLIC", true)];
    const before = JSON.stringify(sources);
    const [group] = project(sources);
    expect(group.objectCount).toBe(3);
    expect(group.children?.map((child) => [child.id, child.schema, child.relationalNavigationOwner])).toEqual([
      ["A-L", "A", "A"],
      ["B-L", "B", "B"],
      ["PUBLIC-L", undefined, "PUBLIC"],
    ]);
    expect(sidebarTreeSecondaryValue(group.children![2], (key) => key)).toBe("PUBLIC");
    expect(JSON.stringify(sources)).toBe(before);
  });
  it("includes shared objects once in single scope and omits repeated owner labels", () => {
    const shared = source("PUBLIC", true);
    const [group] = project([source("A"), source("B"), shared, shared], { selection: { kind: "named", name: "A" } });
    expect(group.children?.map((child) => [child.id, child.relationalNavigationOwner])).toEqual([
      ["A-L", undefined],
      ["PUBLIC-L", "PUBLIC"],
    ]);
    expect(group.objectCount).toBe(2);
  });
  it("never reports a complete count with partial discovery, pagination or a failed source", () => {
    expect(project([source("A")], { discoveryComplete: false })[0].objectCount).toBeUndefined();
    const paged = source("A");
    paged.node.children!.push({ id: "more", type: "load-more", label: "more", loadMore: { parentId: paged.node.id, offset: 1, pageSize: 1 } });
    const [group] = project([paged]);
    expect(group.objectCount).toBeUndefined();
    expect(group.children?.[1].loadMore?.parentId).toBe("A-tables");
    const failed = source("B");
    failed.node.oracleNavigationStatus = { kind: "denied", reason: "denied" };
    expect(project([source("A"), failed])[0].oracleNavigationStatus?.kind).toBe("denied");
    expect(project([source("A"), failed])[0].objectCount).toBeUndefined();
  });
  it("identifies failed source scopes and renders explicit failure text for ordinary projected directories", () => {
    const a = source("A");
    const b = source("B");
    a.node.oracleNavigationStatus = { kind: "denied", reason: "permission denied" };
    b.node.oracleNavigationStatus = { kind: "error", reason: "directory unavailable" };
    const [group] = project([a, b]);
    expect(group.oracleNavigationStatus).toEqual({ kind: "denied", reason: "A: permission denied\nB: directory unavailable" });
    expect(oracleNavigationAuxiliaryText(group, (key) => key)).toBe("tree.navigationStatus.denied");
    expect(group.objectCount).toBeUndefined();
    expect(group.children).toHaveLength(2);
  });
  it("isolates aggregate ids by parent catalog", () => {
    expect(project([source("A")])[0].id).not.toBe(project([source("A")], { container: { connectionId: "c", database: "db", catalog: "other", kind: "schema" } })[0].id);
  });
});
