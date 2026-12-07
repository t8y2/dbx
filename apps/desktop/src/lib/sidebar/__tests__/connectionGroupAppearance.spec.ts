import { describe, expect, it } from "vitest";
import { Cloud, FolderClosed, FolderOpen } from "@lucide/vue";
import { normalizeConnectionGroupColor, normalizeConnectionGroupIcon, parseConnectionGroupCustomColorInput, resolveConnectionGroupIconAppearance } from "@/lib/sidebar/connectionGroupAppearance";
import { buildTreeNodesFromLayout, filterSidebarLayoutByConnectionIds, mergeSidebarLayout, reconcileLayout, updateGroup } from "@/lib/sidebar/sidebarLayout";
import { buildConnectionPickerRows } from "@/lib/connection/connectionPickerTree";
import type { ConnectionConfig, SidebarLayout } from "@/types/database";

function makeConnection(id: string, color?: string): ConnectionConfig {
  return {
    id,
    name: `Conn ${id}`,
    db_type: "mysql",
    host: "127.0.0.1",
    port: 3306,
    username: "root",
    password: "",
    color,
    connect_timeout_secs: 10,
    query_timeout_secs: 30,
    connect_timeout_inherit: false,
    query_timeout_inherit: false,
  };
}

describe("connectionGroupAppearance normalization & resolution", () => {
  it("normalizes short/full hex and rgb(a) colors while rejecting invalid strings", () => {
    expect(normalizeConnectionGroupColor("#abc")).toBe("#aabbcc");
    expect(normalizeConnectionGroupColor(" #3B82F6 ")).toBe("#3b82f6");
    expect(normalizeConnectionGroupColor("rgb(12, 34, 56)")).toBe("rgb(12, 34, 56)");
    expect(normalizeConnectionGroupColor("rgba(12, 34, 56, 0.5)")).toBe("rgba(12, 34, 56, 0.5)");
    expect(normalizeConnectionGroupColor("")).toBeUndefined();
    expect(normalizeConnectionGroupColor("   ")).toBeUndefined();
    expect(normalizeConnectionGroupColor("not-a-color")).toBeUndefined();
    expect(normalizeConnectionGroupColor("#12345")).toBeUndefined();
  });

  it("parses custom hex input with or without leading #", () => {
    expect(parseConnectionGroupCustomColorInput("06b6d4")).toBe("#06b6d4");
    expect(parseConnectionGroupCustomColorInput("#F0A")).toBe("#ff00aa");
    expect(parseConnectionGroupCustomColorInput("#xyz")).toBeNull();
    expect(parseConnectionGroupCustomColorInput("")).toBeNull();
  });

  it("normalizes icon presets and collapses default/unknown keys to undefined", () => {
    expect(normalizeConnectionGroupIcon("cloud")).toBe("cloud");
    expect(normalizeConnectionGroupIcon(" SERVER ")).toBe("server");
    expect(normalizeConnectionGroupIcon("folder")).toBeUndefined();
    expect(normalizeConnectionGroupIcon("")).toBeUndefined();
    expect(normalizeConnectionGroupIcon("unknown-future-icon")).toBeUndefined();
  });

  it("resolves default amber folder and custom icon/color cleanly", () => {
    const collapsedDefault = resolveConnectionGroupIconAppearance(undefined, undefined, false);
    expect(collapsedDefault.icon).toBe(FolderClosed);
    expect(collapsedDefault.iconKey).toBe("folder");
    expect(collapsedDefault.colorClass).toBe("text-amber-500");
    expect(collapsedDefault.colorStyle).toBeUndefined();

    const expandedDefault = resolveConnectionGroupIconAppearance("folder", "", true);
    expect(expandedDefault.icon).toBe(FolderOpen);

    const custom = resolveConnectionGroupIconAppearance("cloud", "#0EA5E9", true);
    expect(custom.icon).toBe(Cloud);
    expect(custom.iconKey).toBe("cloud");
    expect(custom.colorClass).toBe("");
    expect(custom.colorStyle).toEqual({ color: "#0ea5e9" });

    const fallbackUnknown = resolveConnectionGroupIconAppearance("nonexistent", "#invalid", false);
    expect(fallbackUnknown.icon).toBe(FolderClosed);
    expect(fallbackUnknown.iconKey).toBe("folder");
    expect(fallbackUnknown.colorClass).toBe("text-amber-500");
    expect(fallbackUnknown.colorStyle).toBeUndefined();
  });
});

describe("sidebarLayout group editing, persistence compatibility, and tree building", () => {
  it("updates, modifies, and clears group name, color, and icon without leaving stale keys", () => {
    const legacyLayout: SidebarLayout = {
      groups: [{ id: "g1", name: "Production", collapsed: false }],
      order: [{ type: "group", id: "g1", children: [{ type: "connection", id: "c1" }] }],
    };

    const customized = updateGroup(legacyLayout, "g1", {
      name: "Core Prod",
      color: "#E11D48",
      icon: "shield",
    });
    expect(customized.groups[0]).toEqual({
      id: "g1",
      name: "Core Prod",
      collapsed: false,
      color: "#e11d48",
      icon: "shield",
    });

    // Unchanged update returns the same layout reference
    expect(updateGroup(customized, "g1", { name: "Core Prod", color: "#e11d48", icon: "shield" })).toBe(customized);

    // Clearing color & icon omits optional fields cleanly in JSON
    const reset = updateGroup(customized, "g1", { color: "", icon: "folder" });
    expect(reset.groups[0]).toEqual({
      id: "g1",
      name: "Core Prod",
      collapsed: false,
    });
    expect("color" in reset.groups[0]!).toBe(false);
    expect("icon" in reset.groups[0]!).toBe(false);
  });

  it("builds tree nodes backward-compatibly for legacy groups and applies custom color/icon without leaking icon color to nested subgroups", () => {
    const layout: SidebarLayout = {
      groups: [
        { id: "g-legacy", name: "Legacy", collapsed: false },
        { id: "g-prod", name: "Prod", collapsed: false, color: "#ef4444", icon: "shield" },
        { id: "g-sub", name: "Read Replicas", collapsed: true },
      ],
      order: [
        { type: "group", id: "g-legacy", children: [{ type: "connection", id: "c1" }] },
        {
          type: "group",
          id: "g-prod",
          children: [
            { type: "connection", id: "c2" },
            { type: "group", id: "g-sub", children: [{ type: "connection", id: "c3" }] },
          ],
        },
      ],
    };
    const connections = [makeConnection("c1"), makeConnection("c2"), makeConnection("c3")];

    const nodes = buildTreeNodesFromLayout(layout, connections, new Set());
    expect(nodes[0]?.sidebarColor).toBeUndefined();
    expect(nodes[0]?.sidebarIcon).toBeUndefined();
    expect(nodes[0]?.children?.[0]?.sidebarColor).toBeUndefined();

    expect(nodes[1]?.sidebarColor).toBe("#ef4444");
    expect(nodes[1]?.sidebarIcon).toBe("shield");
    expect(nodes[1]?.children?.[0]?.sidebarColor).toBe("#ef4444");

    const subGroupNode = nodes[1]?.children?.[1];
    expect(subGroupNode?.id).toBe("g-sub");
    expect(subGroupNode?.sidebarColor).toBeUndefined();
    expect(subGroupNode?.sidebarIcon).toBeUndefined();
    expect(subGroupNode?.children?.[0]?.sidebarColor).toBe("#ef4444");
  });

  it("preserves group color and icon across reconcile, filter, merge, and connection picker rows", () => {
    const layout: SidebarLayout = {
      groups: [{ id: "g1", name: "Analytics", collapsed: false, color: "#06b6d4", icon: "database" }],
      order: [{ type: "group", id: "g1", children: [{ type: "connection", id: "c1" }] }],
    };

    const reconciled = reconcileLayout(["c1"], layout);
    expect(reconciled.groups[0]).toMatchObject({ color: "#06b6d4", icon: "database" });

    const filtered = filterSidebarLayoutByConnectionIds(layout, ["c1"]);
    expect(filtered.groups[0]).toMatchObject({ color: "#06b6d4", icon: "database" });

    const merged = mergeSidebarLayout({ groups: [], order: [] }, layout);
    expect(merged.groups[0]).toMatchObject({ name: "Analytics", color: "#06b6d4", icon: "database" });

    const pickerRows = buildConnectionPickerRows(layout, [makeConnection("c1")], new Set(), "");
    expect(pickerRows[0]).toMatchObject({ kind: "group", id: "g1", color: "#06b6d4", icon: "database" });

    const searchPickerRows = buildConnectionPickerRows(layout, [makeConnection("c1")], new Set(), "Analytics");
    expect(searchPickerRows[0]).toMatchObject({ kind: "group", id: "g1", color: "#06b6d4", icon: "database" });
  });
});
