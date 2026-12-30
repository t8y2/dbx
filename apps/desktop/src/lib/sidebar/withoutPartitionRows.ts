import type { TreeNode } from "@/types/database";

// Project the final tree including indexed search matches. Never evict partitions
// from the object cache or change the offsets for server-side paging.
export function withoutPartitionRows(nodes: TreeNode[]): TreeNode[] {
  let result: TreeNode[] | undefined;
  for (const [index, node] of nodes.entries()) {
    if (node.type === "group-partitions" || node.type === "group-table-partitions" || node.type === "group-table-subpartitions" || node.type === "partition" || node.type === "subpartition" || (node.type === "table" && node.partitionParentName)) {
      result ??= nodes.slice(0, index);
      continue;
    }
    const children = node.children?.length ? withoutPartitionRows(node.children) : node.children;
    if (children !== node.children) {
      result ??= nodes.slice(0, index);
      result.push({ ...node, children });
    } else result?.push(node);
  }
  return result ?? nodes;
}
