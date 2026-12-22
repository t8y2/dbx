import type { TreeNodeType } from "@/types/database";

const treeGroupNodeTypes = new Set<TreeNodeType>([
  "oracle-db-links",
  "group-columns",
  "group-indexes",
  "group-database-indexes",
  "group-fkeys",
  "group-triggers",
  "group-events",
  "group-constraints",
  "group-table-partitions",
  "group-table-subpartitions",
  "group-tables",
  "group-dolt-system-tables",
  "group-views",
  "group-materialized-views",
  "group-procedures",
  "group-functions",
  "group-function-kinds",
  "group-table-valued-functions",
  "group-scalar-functions",
  "group-sequences",
  "group-synonyms",
  "group-jobs",
  "group-packages",
  "group-package-bodies",
  "group-types",
  "group-partitions",
  "group-extensions",
  "group-event-triggers",
  "group-tablespaces",
  "group-datafiles",
  "type-attributes",
  "type-methods",
]);

export function isTreeGroupNodeType(type: TreeNodeType): boolean {
  return treeGroupNodeTypes.has(type);
}
