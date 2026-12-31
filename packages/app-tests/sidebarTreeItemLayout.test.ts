import { test } from "vitest";
import assert from "node:assert/strict";
import { canSidebarTreeNodeShowExpander, canTreeNodeExpand, canTreeNodePin, canTreeNodeShowExpander, treeLabelWidthClass } from "../../apps/desktop/src/lib/sidebar/sidebarTreeItemLayout.ts";

test("mongodb collection rows can show an expander for metadata groups", () => {
  assert.equal(canTreeNodeShowExpander({ type: "mongo-collection", childCount: 0 }), true);
});

test("ZooKeeper root rows do not show an empty expander", () => {
  assert.equal(canTreeNodeShowExpander({ type: "zookeeper-root", childCount: 0 }), false);
});

test("empty connection groups and virtual groups hide their expander while non-empty groups show it", () => {
  assert.equal(canTreeNodeShowExpander({ type: "connection-group", childCount: 0 }), false);
  assert.equal(canTreeNodeShowExpander({ type: "connection-group", childCount: 1 }), true);
  assert.equal(canTreeNodeShowExpander({ type: "table-vgroup", childCount: 0 }), false);
  assert.equal(canTreeNodeShowExpander({ type: "table-vgroup", childCount: 2 }), true);
});

test("loaded nodes with zero children hide their expander while unloaded nodes keep it", () => {
  assert.equal(canTreeNodeShowExpander({ type: "group-views", childCount: 0, childrenLoaded: false }), true);
  assert.equal(canTreeNodeShowExpander({ type: "group-views", childCount: 0, childrenLoaded: true }), false);
  assert.equal(canTreeNodeShowExpander({ type: "group-views", childCount: 3, childrenLoaded: true }), true);
  assert.equal(canTreeNodeShowExpander({ type: "database", childCount: 0, childrenLoaded: false }), true);
  assert.equal(canTreeNodeShowExpander({ type: "database", childCount: 0, childrenLoaded: true }), false);
  assert.equal(canSidebarTreeNodeShowExpander({ id: "g1", label: "Views", type: "group-views", children: [], isLoading: true }, { childrenLoaded: true }), true);
  assert.equal(canSidebarTreeNodeShowExpander({ id: "g1", label: "Tables", type: "group-tables", children: [] }, { childrenLoaded: true, hasActiveChildSearch: true }), true);
  assert.equal(canSidebarTreeNodeShowExpander({ id: "pkg", label: "PKG", type: "package", children: [] }, { childrenLoaded: false }), true);
  assert.equal(canSidebarTreeNodeShowExpander({ id: "pkg", label: "PKG", type: "package", children: [] }, { childrenLoaded: true }), false);
});

test("native job admin leaf rows do not show an expander, matching user-admin", () => {
  for (const type of ["user-admin", "database-job-admin", "dameng-job-admin"] as const) {
    assert.equal(canTreeNodeExpand(type), false, type);
    assert.equal(canTreeNodeShowExpander({ type, childCount: 0 }), false, type);
  }
});

test("Nacos namespace rows can show the pin action", () => {
  assert.equal(canTreeNodePin("nacos-namespace"), true);
});

test("labels with trailing comments consume the available row width when aligned", () => {
  assert.equal(treeLabelWidthClass({ fullWidth: false, hasTrailingComment: true, alignLeading: true }), "min-w-0 flex-1 truncate");
  // inline/right 模式 label 不撑满，让 comment 紧跟
  assert.equal(treeLabelWidthClass({ fullWidth: false, hasTrailingComment: true, alignLeading: false }), "min-w-0 shrink truncate");
  assert.equal(treeLabelWidthClass({ fullWidth: false, hasTrailingComment: false }), "min-w-0 truncate");
});

test("partition and subpartition rows are leaves and do not show an expander", () => {
  assert.equal(canTreeNodeShowExpander({ type: "partition", childCount: 0 }), false);
  assert.equal(canTreeNodeShowExpander({ type: "subpartition", childCount: 0 }), false);
  assert.equal(canSidebarTreeNodeShowExpander({ id: "p1", label: "P2025", type: "partition" }), false);
  assert.equal(canSidebarTreeNodeShowExpander({ id: "sp1", label: "P2025_EAST", type: "subpartition" }), false);
});

test("horizontal-scroll labels keep their intrinsic width", () => {
  assert.equal(treeLabelWidthClass({ fullWidth: true, hasTrailingComment: true }), "shrink-0 whitespace-nowrap");
});

test("MQTT 连接即使残留旧控制台子节点也不显示展开箭头", () => {
  for (const children of [[], [{ id: "mqtt:mqtt-topic:__console__", label: "Console", type: "mqtt-topic" as const }]]) {
    const node = { id: "mqtt", label: "MQTT", type: "connection" as const, children };
    assert.equal(canSidebarTreeNodeShowExpander(node, { databaseType: "mqtt" }), false);
    assert.equal(canSidebarTreeNodeShowExpander(node, { databaseType: "mysql" }), true);
  }
});
