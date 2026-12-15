import assert from "node:assert/strict";
import { objectIcons } from "../../apps/desktop/src/components/icons/objectIcons.ts";
import { FolderClosed, FolderOpen } from "@lucide/vue";
import { test } from "vitest";
import { getTreeNodeIconInfo } from "../../apps/desktop/src/lib/sidebar/treeNodeIcon.ts";
import type { TreeNode } from "../../apps/desktop/src/types/database.ts";

test("GridFS sidebar nodes use a dedicated cool-color icon treatment", () => {
  const gridfs = getTreeNodeIconInfo({ type: "mongo-gridfs" } as TreeNode);
  const bucket = getTreeNodeIconInfo({ type: "mongo-bucket" } as TreeNode);

  assert.equal(gridfs?.colorClass, "text-cyan-500");
  assert.equal(bucket?.colorClass, "text-cyan-400");
});

test("GridFS sidebar icon mapping stays distinct from Mongo collections", () => {
  const gridfs = getTreeNodeIconInfo({ type: "mongo-gridfs" } as TreeNode);
  const collection = getTreeNodeIconInfo({ type: "mongo-collection" } as TreeNode);

  assert.notEqual(gridfs?.colorClass, collection?.colorClass);
});

test("schema and table sidebar icon colors stay consistent and distinct", () => {
  const schema = getTreeNodeIconInfo({ type: "schema" } as TreeNode);
  const table = getTreeNodeIconInfo({ type: "table" } as TreeNode);
  assert.equal(objectIcons.SCHEMA.colorClass, schema?.colorClass);
  assert.equal(objectIcons.TABLE.colorClass, table?.colorClass);
  assert.equal(objectIcons.TABLE.icon, table?.icon);
  assert.notEqual(objectIcons.SCHEMA.colorClass, objectIcons.TABLE.colorClass);
});

test("schema and linked-server-schema icons show FolderClosed when collapsed and FolderOpen when expanded", () => {
  for (const nodeType of ["schema", "linked-server-schema"] as const) {
    const collapsed = getTreeNodeIconInfo({ type: nodeType, isExpanded: false } as TreeNode);
    const implicitCollapsed = getTreeNodeIconInfo({ type: nodeType } as TreeNode);
    const expanded = getTreeNodeIconInfo({ type: nodeType, isExpanded: true } as TreeNode);

    assert.equal(collapsed?.icon, FolderClosed);
    assert.equal(implicitCollapsed?.icon, FolderClosed);
    assert.equal(expanded?.icon, FolderOpen);
    assert.equal(collapsed?.colorClass, nodeType === "schema" ? objectIcons.SCHEMA.colorClass : "text-sky-400");
    assert.equal(expanded?.colorClass, collapsed?.colorClass);
  }
});
