import type { DatabaseType } from "@/types/database";

// A query tab alone is insufficient: Redis, graph and document targets also
// expose one, but must never receive a relational batch.
const relational = new Set<DatabaseType>(["mysql", "postgres", "opengauss", "gaussdb", "dameng", "oracle", "oceanbase-oracle", "kingbase", "sqlserver", "sqlite"]);
export function supportsMixedBatch(type?: DatabaseType) {
  return !!type && relational.has(type);
}
export function acceptsSqlTarget(source: DatabaseType | undefined, target: DatabaseType | undefined, mixed = false) {
  if (!source || !target) return false;
  return mixed ? supportsMixedBatch(source) && supportsMixedBatch(target) : source === target;
}
