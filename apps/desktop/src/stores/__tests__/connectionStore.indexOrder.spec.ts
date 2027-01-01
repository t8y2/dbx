import { expect, it, vi } from "vitest";
import { TreeNodeLoadRegistry } from "@/lib/metadata/treeNodeLoadHandle";
import type { IndexInfo, TreeNode } from "@/types/database";
import { createTableDetails } from "../connection/tableDetails";

const listIndexes = vi.hoisted(() => vi.fn());
vi.mock("@/lib/backend/api", () => ({ listIndexes }));

it("shows DESC on the matching sidebar key without rewriting index metadata or publishing a stale load", async () => {
  const index: IndexInfo = { name: "ix_mix", columns: ["tenant_id", "score"], key_directions: ["ASC", "DESC"], is_primary: false, is_unique: false };
  listIndexes.mockResolvedValue([index]);
  const parent: TreeNode = { id: "c:db:users:__indexes", type: "group-indexes", label: "Indexes" };
  const loads = new TreeNodeLoadRegistry();
  const publish = vi.fn();
  const details = createTableDetails({
    getConfig: () => ({ id: "c", name: "mysql", db_type: "mysql", host: "localhost", port: 3306, username: "", password: "" }),
    findTableDetailNode: () => parent,
    beginTreeNodeLoad: (node) => loads.begin(node),
    treeNodeLoadTarget: (load) => (load.isCurrent() ? parent : null),
    finishTreeNodeLoad: (load) => load.finish(() => parent),
    setLoadedTableMetadataChildren: publish,
    metadataQuerySchema: () => "db",
    recordMetadataLoadError: vi.fn(),
    completionCacheRevision: () => 0,
    listMongoCompletionFields: vi.fn(),
    publishSidebarForeignKeys: vi.fn(),
  });

  await details.loadIndexes("c", "db", "users");
  expect(publish).toHaveBeenCalledWith(parent, [expect.objectContaining({ label: "ix_mix (tenant_id, score DESC)", meta: index })]);
  expect(index.columns).toEqual(["tenant_id", "score"]);

  const stale = details.loadIndexes("c", "db", "users");
  loads.invalidatePrefix(parent.id);
  await stale;
  expect(publish).toHaveBeenCalledTimes(1);
});
